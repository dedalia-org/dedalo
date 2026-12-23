// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*eslint no-undef: "error"*/



/**
 * MARKDOWN
 * Tiny self-contained markdown renderer shared by tool_assistant and
 * tool_sitebuilder to convert AI-generated markdown responses into safe HTML.
 *
 * Handles the subset of markdown that appears in LLM chat output:
 * - Fenced code blocks (``` ... ```) with optional language label
 * - Inline code (`...`)
 * - **bold** and *italic* / _italic_ spans
 * - [text](url) hyperlinks — http/https only, rendered with rel="noopener noreferrer"
 * - Ordered and unordered lists (-, *, + / 1. 2. …), also right after a text line
 * - Pipe tables (header row, `|---|---|` row, body rows)
 * - Record citations `(section_tipo/section_id)`, when the caller gives a `record_href`
 * - Blockquotes (> …)
 * - ATX headings (# … ######)
 * - Paragraphs separated by blank lines; single newlines become <br>
 *
 * Security model: all raw source text is HTML-escaped via _escape() before any
 * inline substitution runs, so user-supplied content cannot inject tags. Only
 * the renderer's own whitelisted tags are ever emitted. Fenced code block
 * contents are also escaped before being stored, preventing injection through
 * code spans.
 *
 * Usage:
 *   import { markdown } from '../../../core/common/js/utils/markdown.js'
 *   el.innerHTML = markdown.render(llm_response_text)
 *
 * @module markdown
 */

// the sentinel delimiter (see SENTINEL INTEGRITY): a constant, so no regex
// literal spells a control character
const NUL = String.fromCharCode(0)
// a parked href (step 4), restored last (step 7)
const URL_SENTINEL = new RegExp(NUL + 'URL(\\d+)' + NUL, 'g')
// `tipo/id` between citation delimiters: parentheses, a list inside them, table bars.
// Never bare in a sentence, where `mp3/4` is not a record.
const RECORD_CITATION = /(?<=[(|,;]\s*)([a-z]{2,}[0-9]+)\/([0-9]+)(?=\s*[)|,;])/g
// the row under a table's header: `|---|:--:|`
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/
const UL_ITEM = /^\s*[-*+]\s+/
const OL_ITEM = /^\s*\d+\.\s+/
const HEADING = /^(#{1,6})\s+(.+)$/
const CODE_BLOCK = /^\s*\u0000CODEBLOCK\d+\u0000\s*$/

export const markdown = {



	/**
	 * RENDER
	 * Convert a markdown string to safe, escaped HTML.
	 *
	 * Processing is done in a two-pass approach to avoid double-encoding:
	 *   1. Fenced code blocks are extracted and replaced with NUL-delimited
	 *      sentinels (\u0000CODEBLOCK<n>\u0000) so their raw content is never
	 *      subject to the general HTML-escape pass or inline-pattern matching.
	 *      Each block's content is HTML-escaped independently at extraction time.
	 *   2. The remaining text is HTML-escaped globally, neutralising any raw
	 *      HTML or special characters the LLM may have emitted.
	 *   3. Inline code spans are extracted (same sentinel technique) after
	 *      the escape pass, so their already-escaped content is preserved.
	 *   4. Links, bold, and italic inline substitutions run on the escaped text.
	 *   5. The text is split on blank lines and each chunk is read as a run of blocks
	 *      by _render_chunk() (table, list, blockquote, heading, or paragraph).
	 *   6. Sentinels are restored in reverse extraction order to splice the
	 *      pre-built HTML back in without further escaping.
	 *
	 * SENTINEL INTEGRITY (P3-2). A sentinel is renderer-owned: only this function
	 * may produce one, and none may ever land inside an attribute.
	 *   - A NUL in the SOURCE is replaced by U+FFFD before anything runs, so a
	 *     text cannot forge a sentinel (the escape pass leaves NUL untouched).
	 *   - A link URL may not contain a NUL: an inline-code sentinel inside
	 *     `[x](https://a/`b`)` would otherwise be restored as `<code …>` markup
	 *     INSIDE the href. Such a text is not a link (it renders as text).
	 *   - The href itself is parked behind its own sentinel until step 7, so the
	 *     bold/italic passes cannot write `<strong>`/`<em>` into it either.
	 *
	 * @param {string} source - Raw markdown text, typically an LLM chat response.
	 * @param {Object} [options]
	 * @param {Function} [options.record_href] - (section_tipo, section_id) => URL of the
	 *   record. With it, a citation `(oh1/12)`, or one alone in a table cell, is a link.
	 * @returns {string} Safe HTML string ready for innerHTML assignment.
	 *   Returns empty string when source is absent or not a non-empty string.
	 */
	render: function(source, options={}) {

		if (typeof source !== 'string' || source.length === 0) return ''

		// 0. a source NUL can never become a sentinel (see SENTINEL INTEGRITY)
			const src = source.replaceAll(NUL, '\uFFFD')

		// 1. extract fenced code blocks first (so their contents are not parsed)
			// The \u0000 (NUL) character is the sentinel delimiter: step 0 removed every
			// NUL of the source and _escape() never emits one, so during restore
			// (step 7) a sentinel can only be one this function wrote.
			const code_blocks = []
			let text = src.replace(
				/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g,
				function(_m, lang, code) {
					const idx = code_blocks.length
					code_blocks.push(
						'<pre class="md_code_block"><code'
						+ (lang ? ' class="lang-' + markdown._escape_attr(lang) + '"' : '')
						+ '>' + markdown._escape(code) + '</code></pre>'
					)
					return '\u0000CODEBLOCK' + idx + '\u0000'
				}
			)

		// 2. escape remaining HTML
			// (!) Must run AFTER fenced-block extraction so that extracted block
			// sentinels (which contain \u0000 escape sequences, not HTML) are not
			// double-escaped. The already-built HTML in code_blocks[] is safe.
			text = markdown._escape(text)

		// 3. inline code
			// After the global escape pass, backtick delimiters are still plain
			// backtick characters (not affected by _escape()), so this pattern
			// still matches. Captured content 'c' is already HTML-escaped.
			const inline_codes = []
			text = text.replace(/`([^`\n]+)`/g, function(_m, c) {
				const idx = inline_codes.length
				inline_codes.push('<code class="md_code_inline">' + c + '</code>')
				return '\u0000INLINECODE' + idx + '\u0000'
			})

		// 4. links [text](url)
			// Only http/https URLs are matched, preventing javascript: or data: injection.
			// The label text is already HTML-escaped from step 2, and so is the URL
			// (its quotes are entities: it cannot leave the attribute).
			// (!) A URL holding a NUL holds a sentinel (step 0 removed every source
			// NUL): it is no link. The href is parked behind an URL sentinel until
			// step 7, out of reach of the inline passes below.
			const urls = []
			text = text.replace(
				/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
				function(_m, label, url) {
					if (url.includes(NUL)) {
						return _m
					}
					const idx = urls.length
					urls.push(url)
					return '<a href="\u0000URL' + idx + '\u0000" target="_blank" rel="noopener noreferrer">' + label + '</a>'
				}
			)
			// record citations. The href is the caller's, escaped here and parked like
			// any other; the text is only a tipo and an id (RECORD_CITATION).
			if (typeof options.record_href==='function') {
				text = text.replace(RECORD_CITATION, function(citation, section_tipo, section_id) {
					const idx = urls.length
					urls.push(markdown._escape(options.record_href(section_tipo, section_id)))
					return '<a href="\u0000URL' + idx + '\u0000" target="_blank" rel="noopener noreferrer">' + citation + '</a>'
				})
			}

		// 5. bold + italic
			// Bold (**…**) must be substituted before single-asterisk italic (*…*)
			// so that double-asterisk delimiters are consumed first; otherwise the
			// first * of ** would match the italic pattern and leave a dangling *.
			text = text.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
			text = text.replace(/\*([^*\n]+)\*/g, '<em>$1</em>')
			text = text.replace(/(^|\s)_([^_\n]+)_(?=\s|$)/g, '$1<em>$2</em>')
			// Underscore italic is limited to whitespace-bounded spans to avoid
			// italicising underscores inside snake_case identifiers.

		// 6. block-level: split by blank lines into chunks
			// Two or more consecutive newlines delimit paragraph/block boundaries.
			const chunks = text.split(/\n{2,}/)
			const html_chunks = chunks.map(function(chunk) {
				return markdown._render_chunk(chunk)
			})
			let html = html_chunks.join('\n')

		// 7. restore inline codes & code blocks
			// Inline codes are restored first; block restore follows. parseInt radix
			// 10 guards against octal misparse of the sentinel index on older runtimes.
			html = html.replace(/\u0000INLINECODE(\d+)\u0000/g, function(_m, idx) {
				return inline_codes[parseInt(idx, 10)] || ''
			})
			html = html.replace(/\u0000CODEBLOCK(\d+)\u0000/g, function(_m, idx) {
				return code_blocks[parseInt(idx, 10)] || ''
			})
			// the hrefs last: a URL holds no sentinel (step 4), so nothing restored
			// above can reach an attribute
			html = html.replace(URL_SENTINEL, function(_m, idx) {
				return urls[parseInt(idx, 10)] || ''
			})

		return html
	},



	/**
	 * _RENDER_CHUNK
	 * Render one chunk (text between blank lines) as its run of blocks. By now the text is
	 * HTML-escaped, code spans are sentinels, and the inline HTML is in place.
	 *
	 * A chunk may hold several blocks: a model writes `Results:` and its list, or its
	 * table, with no blank line between them (RDA-430).
	 *
	 * @param {string} chunk
	 * @returns {string} the blocks' HTML
	 */
	_render_chunk: function(chunk) {

		const lines		= chunk.split('\n')
		const blocks	= []
		let index		= 0
		while (index < lines.length) {
			if (lines[index].trim()==='') {
				index++
				continue
			}
			const kind	= markdown._block_kind(lines, index)
			let end		= index + 1
			while (end < lines.length && markdown._continues(kind, lines, end)) end++
			blocks.push(BLOCK_RENDERERS[kind](lines.slice(index, end)))
			index = end
		}

		return blocks.join('\n')
	},



	/**
	 * _BLOCK_KIND
	 * The block that STARTS at a line. Nested lists are not supported.
	 * @param {string[]} lines
	 * @param {number} index
	 * @returns {string} a BLOCK_RENDERERS key
	 */
	_block_kind: function(lines, index) {

		const line = lines[index]
		if (CODE_BLOCK.test(line)) return 'code'
		if (line.startsWith('&gt;')) return 'quote'
		if (UL_ITEM.test(line)) return 'ul'
		if (OL_ITEM.test(line)) return 'ol'
		if (HEADING.test(line)) return 'heading'
		return markdown._is_table_head(lines, index) ? 'table' : 'paragraph'
	},



	/**
	 * _IS_TABLE_HEAD
	 * A row whose next line is a rule with as many cells.
	 */
	_is_table_head: function(lines, index) {

		const rule = lines[index + 1]
		if (rule===undefined || !lines[index].includes('|') || !TABLE_RULE.test(rule)) {
			return false
		}
		return markdown._cells(lines[index]).length===markdown._cells(rule).length
	},



	/**
	 * _CONTINUES
	 * Whether a line belongs to the block of `kind` opened above it.
	 * @returns {boolean}
	 */
	_continues: function(kind, lines, index) {

		const line = lines[index]
		if (kind==='code' || kind==='heading') return false
		if (kind==='table') return line.includes('|')
		const next = markdown._block_kind(lines, index)
		if (next===kind) return true
		// an indented text line is the rest of its list item
		if (kind==='ul' || kind==='ol') return next==='paragraph' && /^\s/.test(line)
		// a number opens a list inside a paragraph only from 1: `In\n1936. ...` is prose
		return kind==='paragraph' && next==='ol' && !/^\s*1\./.test(line)
	},



	/**
	 * _CELLS
	 * The cells of a table row; `\\|` is a bar inside a cell.
	 * @param {string} row
	 * @returns {string[]}
	 */
	_cells: function(row) {
		return row.trim()
			.replace(/^\|/, '')
			.replace(/(?<!\\)\|$/, '')
			.split(/(?<!\\)\|/)
			.map(function(cell) { return cell.trim().replaceAll('\\|', '|') })
	},



	/**
	 * _LIST
	 * @param {string} tag - 'ul' | 'ol'
	 * @param {RegExp} marker - the item marker
	 * @param {string[]} lines
	 * @returns {string}
	 */
	_list: function(tag, marker, lines) {

		const items = []
		for (const line of lines) {
			if (marker.test(line)) {
				items.push(line.replace(marker, ''))
			} else {
				items[items.length - 1] += '<br>' + line.trim()
			}
		}
		return '<' + tag + ' class="md_list">'
			+ items.map(function(item) { return '<li>' + item + '</li>' }).join('')
			+ '</' + tag + '>'
	},



	/**
	 * _TABLE
	 * @param {string[]} lines - header row, rule, body rows
	 * @returns {string}
	 */
	_table: function(lines) {

		const width	= markdown._cells(lines[0]).length
		const row	= function(line, tag) {
			const cells = markdown._cells(line)
			let html = ''
			for (let i = 0; i < width; i++) {
				html += '<' + tag + '>' + (cells[i] ?? '') + '</' + tag + '>'
			}
			return '<tr>' + html + '</tr>'
		}
		return '<div class="md_table_wrap"><table class="md_table"><thead>' + row(lines[0], 'th') + '</thead><tbody>'
			+ lines.slice(2).map(function(line) { return row(line, 'td') }).join('')
			+ '</tbody></table></div>'
	},



	/**
	 * _ESCAPE
	 * HTML-escape a string so that it is safe to embed as text content or as an
	 * attribute value (with quotes) inside an HTML document.
	 *
	 * The five characters replaced are the minimal set required to prevent HTML
	 * injection: ampersand first (to avoid double-encoding subsequent entities),
	 * then angle brackets, double quote, and single quote.
	 *
	 * (!) The ampersand replacement MUST remain first in the chain. Placing it
	 * after '<' or '>' would double-encode the '&' in '&lt;' / '&gt;'.
	 *
	 * @param {string} s - Raw text that may contain HTML-special characters.
	 * @returns {string} HTML-escaped string; all five special characters replaced
	 *   with their named or numeric HTML entities.
	 */
	_escape: function(s) {
		return s
			.replace(/&/g, '&amp;')
			.replace(/</g, '&lt;')
			.replace(/>/g, '&gt;')
			.replace(/"/g, '&quot;')
			.replace(/'/g, '&#39;')
	},



	/**
	 * _ESCAPE_ATTR
	 * Sanitise a string for use as an HTML attribute value in a context where
	 * only alphanumeric characters and the safe punctuation [-_] are acceptable.
	 *
	 * Used exclusively to sanitise fenced code-block language labels before they
	 * are written into a class="lang-<label>" attribute. The allowlist approach
	 * (strip everything outside [a-zA-Z0-9_-]) is stricter than HTML-escaping
	 * and ensures no quote, angle-bracket, or whitespace can escape the attribute
	 * even if the surrounding HTML is constructed by string concatenation.
	 *
	 * @param {string} s - Raw language identifier string, e.g. 'javascript', 'py'.
	 * @returns {string} String with all characters outside [a-zA-Z0-9_-] removed.
	 *   Returns an empty string when no allowed characters are present.
	 */
	_escape_attr: function(s) {
		return s.replace(/[^a-zA-Z0-9_-]/g, '')
	}



}//end markdown



/**
 * BLOCK_RENDERERS
 * The HTML of each block kind (_block_kind), from its own lines.
 */
const BLOCK_RENDERERS = {
	code		: (lines) => lines[0].trim(),
	quote		: (lines) => '<blockquote class="md_blockquote">'
		+ lines.map((line) => line.replace(/^&gt;\s?/, '')).join('<br>') + '</blockquote>',
	ul			: (lines) => markdown._list('ul', UL_ITEM, lines),
	ol			: (lines) => markdown._list('ol', OL_ITEM, lines),
	heading		: (lines) => {
		const [, marks, title] = lines[0].match(HEADING)
		return '<h' + marks.length + ' class="md_heading">' + title + '</h' + marks.length + '>'
	},
	table		: (lines) => markdown._table(lines),
	paragraph	: (lines) => '<p class="md_paragraph">' + lines.join('<br>') + '</p>'
}//end BLOCK_RENDERERS

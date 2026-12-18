// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*eslint no-undef: "error"*/

/**
 * HTML_DATA_STATE
 * The client twin of the server's mapDataText (component_text_area/tag_html.ts,
 * RCY-024): `render` runs over every DATA-STATE text run of a stored HTML string
 * — the text the HTML tokenizer emits as characters — and never over a tag, an
 * attribute value, a comment or a raw-text body (script, style, textarea, title,
 * xmp, iframe, noembed, noframes, noscript, plaintext). Those pass through byte
 * for byte.
 *
 * WHY: a Dédalo bracket mark stored INSIDE an attribute value
 * (`<img alt="[geo-n-1- onerror=alert(1)//-data::data]">`) rendered in place put
 * the badge template's own `"` into the host attribute, closing it — the label
 * became an attribute of the editor's element. A mark is rendered only where
 * the browser will read TEXT.
 *
 * A hand tokenizer (no DOM: the module also runs under Bun in the server's gate,
 * test/unit/tag_marks_data_state_native.test.ts, where it is judged against the
 * server's HTML5 tokenizer on the same corpus). It follows the HTML §13.2.5
 * states that decide "is this `<` markup, and where does the markup end":
 * tag open / end tag open, tag name, attribute name and value (double-, single-
 * and un-quoted), comment (`<!-->`, `<!--->`, `-->`, `--!>`), bogus comment
 * (`<!…>`, `<?…>`, `</…>` not starting with a letter) and the raw-text bodies.
 * An unterminated tag, comment or raw-text body keeps the rest out of the data
 * state — as the browser does.
 *
 * FOREIGN CONTENT (`<svg>`, `<math>`) is NOT modelled: inside it the raw-text
 * names are ordinary elements and `<![CDATA[` runs to `]]>`, and an HTML end tag
 * can leave it implicitly. So from a foreign root's start tag to the END of the
 * text nothing is data (withholds more, never less). The save sanitizer strips
 * both roots; only unsanitized legacy HTML carries one.
 */

/** Elements whose body is raw text / RCDATA, never data. */
const RAW_TEXT_ELEMENTS = new Set([
	'script',
	'style',
	'textarea',
	'title',
	'xmp',
	'iframe',
	'noembed',
	'noframes',
	'noscript',
	'plaintext',
]);

/** Foreign-content roots: from one, the rest of the text is withheld. */
const FOREIGN_ROOTS = new Set(['svg', 'math']);

/** ASCII letter (a tag name's first character). */
const is_alpha = (c) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');

/** HTML whitespace (tab, LF, FF, CR, space). */
const is_space = (c) => c === ' ' || c === '\t' || c === '\n' || c === '\f' || c === '\r';

/** The tokenizer's lower-casing: ASCII letters only, one code unit for one. */
const ascii_lower = (text) => text.replace(/[A-Z]/g, (c) => c.toLowerCase());

/**
 * WALK_HTML
 * The string in order, as data-state runs (possibly empty) and the markup between them.
 * A raw-text body belongs to its start tag's markup.
 * @param {string} html - stored rich text
 * @param {function(string): void} on_text
 * @param {function(string): void} on_markup
 * @returns {void}
 */
const walk_html = (html, on_text, on_markup) => {
	let run_start = 0;
	let at = html.indexOf('<');
	while (at !== -1) {
		const markup = markup_at(html, at);
		if (markup === null) {
			// a '<' the tokenizer emits as a character: still data
			at = html.indexOf('<', at + 1);
			continue;
		}
		const end =
			markup.raw_text === null ? markup.end : raw_text_end(html, markup.end, markup.raw_text);
		on_text(html.slice(run_start, at));
		on_markup(html.slice(at, end));
		if (end >= html.length) {
			return;
		}
		run_start = end;
		at = html.indexOf('<', end);
	}

	on_text(html.slice(run_start));
}; //end walk_html

/**
 * MAP_DATA_TEXT
 * @param {string} html - stored rich text
 * @param {function(string): string} render - applied to each data-state run
 * @returns {string} html with every data-state run replaced by render(run)
 */
export const map_data_text = (html, render) => {
	let out = '';
	walk_html(
		html,
		(run) => {
			out += render(run);
		},
		(markup) => {
			out += markup;
		},
	);

	return out;
}; //end map_data_text

/**
 * SPLIT_PARAGRAPHS
 * The string cut at every `<p>` and `</p>` TAG (the separators are dropped, as
 * String.split does). The same characters inside an attribute value are not a
 * separator: cut there, the rest of the value was read as markup of its own.
 * @param {string} html - stored rich text
 * @returns {Array<string>} at least one fragment
 */
export const split_paragraphs = (html) => {
	const fragments = [''];
	const keep = (part) => {
		fragments[fragments.length - 1] += part;
	};
	walk_html(html, keep, (markup) => {
		if (markup === '<p>' || markup === '</p>') {
			fragments.push('');
		} else {
			keep(markup);
		}
	});

	return fragments;
}; //end split_paragraphs

/**
 * MARKUP_AT
 * The markup that starts at `html[at] === '<'`, or null when this '<' is text.
 * @param {string} html
 * @param {number} at
 * @returns {{end: number, raw_text: string|null}|null}
 */
const markup_at = (html, at) => {
	const next = html[at + 1];
	if (next === '!') {
		return {
			end: html.startsWith('<!--', at) ? comment_end(html, at) : bogus_end(html, at),
			raw_text: null,
		};
	}
	if (next === '?') {
		return { end: bogus_end(html, at), raw_text: null };
	}
	if (next === '/') {
		return end_tag_at(html, at);
	}
	if (next !== undefined && is_alpha(next)) {
		const tag = tag_end(html, at + 1);
		const withheld = RAW_TEXT_ELEMENTS.has(tag.name) || FOREIGN_ROOTS.has(tag.name);
		return { end: tag.end, raw_text: withheld ? tag.name : null };
	}

	return null;
}; //end markup_at

/**
 * END_TAG_AT
 * `</` + letter is an end tag (attributes parsed like a start tag's), `</>` is
 * dropped, `</` at the very end is text, anything else a bogus comment.
 */
const end_tag_at = (html, at) => {
	const next = html[at + 2];
	if (next === undefined) {
		return null;
	}
	if (next === '>') {
		return { end: at + 3, raw_text: null };
	}
	if (is_alpha(next)) {
		return { end: tag_end(html, at + 2).end, raw_text: null };
	}

	return { end: bogus_end(html, at), raw_text: null };
}; //end end_tag_at

/**
 * COMMENT_END
 * After `<!--`: `<!-->` and `<!--->` close at once; otherwise the first `-->` or
 * `--!>`; none = the rest of the text.
 */
const comment_end = (html, at) => {
	if (html.startsWith('<!-->', at)) return at + 5;
	if (html.startsWith('<!--->', at)) return at + 6;

	const close = html.indexOf('-->', at + 4);
	const bang = html.indexOf('--!>', at + 4);
	const ends = [close === -1 ? -1 : close + 3, bang === -1 ? -1 : bang + 4].filter(
		(end) => end !== -1,
	);

	return ends.length === 0 ? html.length : Math.min(...ends);
}; //end comment_end

/** A bogus comment / declaration: up to and including the next '>' (none = the rest). */
const bogus_end = (html, at) => {
	const close = html.indexOf('>', at + 2);

	return close === -1 ? html.length : close + 1;
}; //end bogus_end

/**
 * TAG_END
 * From a tag name's first letter: the name (lowercase) and the index after the
 * closing '>' — attribute values quoted with `"` or `'` may hold '>'.
 * @returns {{end: number, name: string}}
 */
const tag_end = (html, start) => {
	const len = html.length;
	let i = start;
	while (i < len && !is_space(html[i]) && html[i] !== '/' && html[i] !== '>') i++;
	const name = ascii_lower(html.slice(start, i));

	while (i < len) {
		const c = html[i];
		if (c === '>') {
			return { end: i + 1, name };
		}
		if (is_space(c) || c === '/') {
			i++;
			continue;
		}
		i = attribute_end(html, i);
	}

	return { end: len, name };
}; //end tag_end

/**
 * ATTRIBUTE_END
 * One attribute from its name's first character (which may be '='): the index
 * after its value — or after its name when it has none.
 */
const attribute_end = (html, start) => {
	const len = html.length;
	let i = start + 1;
	while (i < len && !is_space(html[i]) && html[i] !== '/' && html[i] !== '>' && html[i] !== '=')
		i++;

	let j = i;
	while (j < len && is_space(html[j])) j++;
	if (html[j] !== '=') {
		return j;
	}
	j++;
	while (j < len && is_space(html[j])) j++;

	const quote = html[j];
	if (quote === '"' || quote === "'") {
		const close = html.indexOf(quote, j + 1);
		return close === -1 ? len : close + 1;
	}
	while (j < len && !is_space(html[j]) && html[j] !== '>') j++;

	return j;
}; //end attribute_end

/**
 * RAW_TEXT_END
 * Where a raw-text body ends: at its `</name` followed by whitespace, '/' or '>'
 * (any case). `plaintext`, a foreign root and an unclosed body run to the end
 * of the text.
 */
const raw_text_end = (html, from, name) => {
	if (name === 'plaintext' || FOREIGN_ROOTS.has(name)) {
		return html.length;
	}
	// on the string itself: an offset taken from a lower-cased COPY drifts ('İ'
	// lower-cases to two code units) and a mark in a later attribute rendered
	let at = html.indexOf('</', from);
	while (at !== -1) {
		const name_end = at + 2 + name.length;
		const after = html[name_end];
		if (
			ascii_lower(html.slice(at + 2, name_end)) === name &&
			(after === undefined || after === '>' || after === '/' || is_space(after))
		) {
			return at;
		}
		at = html.indexOf('</', at + 2);
	}

	return html.length;
}; //end raw_text_end

// @license-end

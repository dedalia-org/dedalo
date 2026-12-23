// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*eslint no-undef: "error"*/

/**
 * TAG_LABEL
 * The ONE tag-label clip of the engine — client AND server (RCZ-104).
 *
 * A pure module (no DOM, no imports, no globals) so the same bytes run in the
 * browser (component_text_area build_data_tag) and in Bun
 * (src/core/components/component_text_area/tags_persons.ts, the person tag the
 * server builds). Gate: test/unit/tags_persons_code_points.test.ts.
 *
 * The tag grammar's label is `[^-]{0,22}`, matched per UTF-16 unit. A UTF-16
 * `substring(0, 22)` can cut an astral character (𠮷, U+20BB7) in half; the lone
 * surrogate makes every later save of the text refused (not storable text). The
 * clip walks CODE POINTS and drops one that would cross the cap, never half.
 */

/** The grammar's label cap, in UTF-16 units. */
export const TAG_LABEL_MAX_UNITS = 22;

/**
 * SAFE_TAG_LABEL
 * '-' → '_' (the field separator) and clipped to TAG_LABEL_MAX_UNITS units on a
 * code-point boundary. `<` and `>` are dropped: a rebuilt mark is written back as
 * HTML text, where they would open a tag inside it (SEC7-162). Every other character
 * stays, quotes and `&` included (RDA-149): the editor rebuilds EVERY mark on each
 * change, so a character dropped here is lost from marks nobody touched. The sinks
 * escape the label (tr.js esc). It does NOT trim: the client's tag labels never were
 * trimmed (a rebuilt tag keeps its bytes); the server's person label trims
 * before it clips (tags_persons.ts personTagLabel).
 * @param {string} label
 * @returns {string}
 */
export const safe_tag_label = (label) => {
	let clipped = '';
	for (const code_point of String(label)
		.replace(/-/g, '_')
		.replace(/[<>]/g, '')) {
		if (clipped.length + code_point.length > TAG_LABEL_MAX_UNITS) {
			break;
		}
		clipped += code_point;
	}

	return clipped;
}; //end safe_tag_label

// @license-end

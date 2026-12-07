// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global DEDALO_CORE_URL */
/*eslint no-undef: "error"*/

/**
 * RECORD_LINKS
 * Record addresses (`<section_tipo>/<section_id>`, e.g. `zzmp0/12`) inside the
 * ontology tools' operator text, turned into links that open the record in edit
 * mode — the staged machine-name configuration (held nodes, machine-name
 * findings, refused records) names the SOURCE RECORD the operator must complete,
 * and a name with no way to reach it is half a message.
 *
 * Shared by tool_ontology_parser (inspect: held nodes / machine-name findings) and
 * tool_ontology (set_records: the STRUCTURED held records + refused lines). Held
 * records arrive as {section_tipo, section_id, node, detail}: their link is built
 * from those fields, never parsed out of a message. Pure helpers first (tested in
 * test_ontology_config_tools.js), the DOM writers after. Every piece of server
 * text is written as a TEXT node (SEC-031 / DS-1): only the address becomes an
 * element, and its href is built from the two validated parts, never from the text.
 */

// imports
import { ui } from '../../../core/common/js/ui.js';
import { object_to_url_vars, open_window } from '../../../core/common/js/utils/index.js';

/**
 * RECORD_ADDRESS_PATTERN
 * One address: a section tipo (letters, then digits — `<tld>0`, `localontology0`)
 * and a positive section id. Not preceded by a word char, '/', '.' or '-' so a
 * path fragment (`/media/x1/2`) or a longer token is never read as an address.
 */
const RECORD_ADDRESS_PATTERN = /(?<![\w/.-])([a-z][a-z_]*\d+)\/(\d+)(?![\w/])/g;

/**
 * PARSE_RECORD_ADDRESS
 * `'zzmp0/12'` → `{section_tipo:'zzmp0', section_id:12}`; anything else → null.
 * @param {string} source
 * @returns {Object|null}
 */
export const parse_record_address = (source) => {
	if (typeof source !== 'string') {
		return null;
	}
	const match = source.match(/^([a-z][a-z_]*\d+)\/(\d+)$/);
	if (!match) {
		return null;
	}
	const section_id = parseInt(match[2]);
	return section_id > 0 ? { section_tipo: match[1], section_id } : null;
}; //end parse_record_address

/**
 * RECORD_ADDRESS_SEGMENTS
 * Splits a text into plain segments and address segments, in order:
 * `'held: zzmp0/12 x'` → `[{text:'held: '}, {text:'zzmp0/12', address:{…}}, {text:' x'}]`.
 * Joining every `text` gives back the input exactly.
 * @param {string} text
 * @returns {Array<{text:string, address?:Object}>}
 */
export const record_address_segments = (text) => {
	const value = String(text ?? '');
	const segments = [];
	let cursor = 0;
	for (const match of value.matchAll(RECORD_ADDRESS_PATTERN)) {
		const address = parse_record_address(match[0]);
		if (!address) {
			continue;
		}
		if (match.index > cursor) {
			segments.push({ text: value.slice(cursor, match.index) });
		}
		segments.push({ text: match[0], address });
		cursor = match.index + match[0].length;
	}
	if (cursor < value.length) {
		segments.push({ text: value.slice(cursor) });
	}
	return segments;
}; //end record_address_segments

/**
 * RECORD_URL
 * The edit page of one record, as the other record links of the client build it
 * (view_graph_solved_section): no session save, so opening it never moves the
 * section's stored navigation.
 * @param {Object} address - {section_tipo, section_id}
 * @returns {string}
 */
export const record_url = (address) =>
	DEDALO_CORE_URL +
	'/page/?' +
	object_to_url_vars({
		tipo: address.section_tipo,
		section_tipo: address.section_tipo,
		id: address.section_id,
		mode: 'edit',
		session_save: false,
		menu: true,
	}); //end record_url

/**
 * RENDER_RECORD_LINK
 * An anchor to one record: a click opens it in its own window (middle-click /
 * copy-link keep the plain href).
 * @param {Object} address - {section_tipo, section_id}
 * @param {HTMLElement|null} parent
 * @param {string|null} [title]
 * @returns {HTMLElement}
 */
export const render_record_link = (address, parent, title = null) => {
	const url = record_url(address);
	const link = ui.create_dom_element({
		element_type: 'a',
		class_name: 'record_link',
		href: url,
		text_content: address.section_tipo + '/' + address.section_id,
		parent: parent,
	});
	if (title) {
		link.title = title;
	}
	link.addEventListener('click', (e) => {
		e.preventDefault();
		e.stopPropagation();
		open_window({
			url: url,
			name: 'record_view_' + address.section_tipo + '_' + address.section_id,
		});
	});
	return link;
}; //end render_record_link

/**
 * APPEND_LINKED_TEXT
 * Appends `text` to `parent`: plain segments as text nodes, every record address
 * as a link (render_record_link).
 * @param {HTMLElement} parent
 * @param {string} text
 * @param {string|null} [link_title]
 * @returns {HTMLElement} parent
 */
export const append_linked_text = (parent, text, link_title = null) => {
	for (const segment of record_address_segments(text)) {
		if (segment.address) {
			render_record_link(segment.address, parent, link_title);
		} else {
			parent.appendChild(document.createTextNode(segment.text));
		}
	}
	return parent;
}; //end append_linked_text

/**
 * APPEND_LINKED_LINES
 * Appends each line separated by <br>, record addresses linked.
 * @param {HTMLElement} parent
 * @param {string|string[]} lines
 * @param {string|null} [link_title]
 * @returns {HTMLElement} parent
 */
export const append_linked_lines = (parent, lines, link_title = null) => {
	const list = (Array.isArray(lines) ? lines : [lines]).filter(
		(line) => line !== null && line !== undefined,
	);
	list.forEach((line, index) => {
		if (index > 0) {
			parent.appendChild(document.createElement('br'));
		}
		append_linked_text(parent, line, link_title);
	});
	return parent;
}; //end append_linked_lines

/**
 * HELD_RECORD_ADDRESS
 * A set_records `held` item → its validated address, or null (a malformed item is
 * written as text only, never linked).
 * @param {Object} item - {section_tipo, section_id, node, detail}
 * @returns {Object|null}
 */
export const held_record_address = (item) => {
	if (!item || typeof item !== 'object') {
		return null;
	}
	return parse_record_address(String(item.section_tipo) + '/' + String(item.section_id));
}; //end held_record_address

/**
 * APPEND_HELD_RECORDS
 * The set_records `held` list (tools/tool_ontology/server/tool_ontology.ts
 * ontologyWriteResponse): one line per record, separated by <br> — the record LINK
 * built from the item's own fields, then its `detail` as TEXT.
 * @param {HTMLElement} parent
 * @param {Array} held
 * @param {string|null} [link_title]
 * @returns {HTMLElement} parent
 */
export const append_held_records = (parent, held, link_title = null) => {
	const list = Array.isArray(held) ? held : [];
	list.forEach((item, index) => {
		if (index > 0) {
			parent.appendChild(document.createElement('br'));
		}
		const address = held_record_address(item);
		if (address) {
			render_record_link(address, parent, link_title);
			parent.appendChild(document.createTextNode(': '));
		}
		parent.appendChild(document.createTextNode(String(item?.detail ?? '')));
	});
	return parent;
}; //end append_held_records

// @license-end

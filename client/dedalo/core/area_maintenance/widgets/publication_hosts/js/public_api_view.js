// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global get_label */
/*eslint no-undef: "error"*/

// imports
import { ui } from '../../../../common/js/ui.js';
import { fact_row, section } from '../../update_code/js/render_update_status.js';

/**
 * PUBLIC_API_VIEW
 * The paired host card's "Public API addresses" block (clarity plan P4): EVERY
 * address `provision init` fetched through the web server on its last screen
 * (the server's row `public_api`, built from the agent's public_urls.ts — the
 * same list; gate test/unit/publication_host_final_urls_native.test.ts), so the
 * operator never guesses a path. Server row shape
 * (WC-2026-11-28-publication-api-docs-from-pairing, addendum 2026-11-29):
 *   public_api: { urls: Array<{id, api, url, kind, loaded_by}>,
 *                 paths_from: 'draft' | 'default' | 'drafts_unreadable' } | null
 * Each address is labelled by its id (`publication_hosts_api_url_<id, dots as
 * underscores>`, runtime-built keys: every id has one in the catalogs), its
 * URL a link set as TEXT and only for an http(s) address (SEC-XSS: operator
 * data). A file a page loads is marked as such by the label. Paths from the
 * agent's defaults are said so: the panel never presents a guess as a fact.
 * Nothing for a row without `public_api` (no public URL, or an older server).
 */

/** The label key of one address id (`v2.swagger.css` → `publication_hosts_api_url_v2_swagger_css`). */
export const public_api_label_key = (id) =>
	`publication_hosts_api_url_${String(id).replace(/[^a-z0-9]+/gi, '_')}`;

/** Only an absolute http(s) address becomes a link. */
const is_http_url = (url) => typeof url === 'string' && /^https?:\/\/[^\s]+$/i.test(url);

/**
 * ADDRESS_ROW
 * One address: its label (by id), its URL a link when it is http(s), else a dash.
 * @param {HTMLElement} readout
 * @param {{id: string, url: string}} entry
 * @returns {void}
 */
const address_row = (readout, entry) => {
	const row = fact_row(readout, get_label[public_api_label_key(entry.id)] || entry.id, '', true);
	row.dataset.id = entry.id;
	const value = row.querySelector('.dd_v');
	if (!is_http_url(entry.url)) return;
	value.textContent = '';
	const link = ui.create_dom_element({
		element_type: 'a',
		class_name: 'public_api_url',
		href: entry.url,
		text_content: entry.url,
		parent: value,
	});
	link.target = '_blank';
	link.rel = 'noopener noreferrer';
}; //end address_row

/** Paths from the agent's defaults are said so (never presented as a fact). */
const default_paths_row = (readout) =>
	fact_row(
		readout,
		get_label.publication_hosts_public_api_paths || 'Paths',
		get_label.publication_hosts_public_api_default_paths ||
			'the default paths: no panel draft is paired to this host',
		false,
	);

/** The paths are the defaults because the drafts could not be read — not a known fact (P2-22). */
const unreadable_drafts_row = (readout) =>
	fact_row(
		readout,
		get_label.publication_hosts_public_api_paths || 'Paths',
		get_label.publication_hosts_public_api_drafts_unreadable ||
			'the default paths: the drafts could not be read, so a paired draft\'s own paths are not known',
		false,
	);

/** The row's entries that carry an id (an older or malformed value shows none of the rest). */
const entries_of = (public_api) =>
	(Array.isArray(public_api?.urls) ? public_api.urls : []).filter(
		(entry) => entry && typeof entry.id === 'string',
	);

/**
 * RENDER_PUBLIC_API
 * @param {HTMLElement} card - the host card
 * @param {Object|null|undefined} public_api - the row's `public_api`
 * @returns {HTMLElement|null} the block's readout, or null when nothing is shown
 */
export const render_public_api = (card, public_api) => {
	const entries = entries_of(public_api);
	if (entries.length === 0) return null;

	const readout = section(card, get_label.publication_hosts_public_api || 'Public API addresses');
	readout.classList.add('public_api_urls');
	for (const entry of entries) address_row(readout, entry);
	if (public_api.paths_from === 'default') default_paths_row(readout);
	if (public_api.paths_from === 'drafts_unreadable') unreadable_drafts_row(readout);
	return readout;
}; //end render_public_api

// @license-end

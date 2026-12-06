// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*eslint no-undef: "error"*/

/**
 * RELATED_RECORDS_FILTER
 * The SQO filter that pins the relation_list "open related records" window
 * (WC-2026-12-05-search-references-leaf).
 *
 * The window shows the records of one section that link TO the host record.
 * It is pinned by a `references` leaf — a bounded server-side reference to
 * "the records that hold a locator pointing at the host" — never by the list of
 * their ids: that list grew with the number of referencing records, and for a
 * heavily cited record (a mint, a toponym) its comma-separated `q` passed the
 * server's 64 KiB search-value bound and the window could not open.
 *
 * The leaf's locator is EXACTLY the one the relation_list panel's own
 * `sqo.filter_by_locators` sends (relation_list.build), so the window's rows are
 * the panel's rows for that section; the section itself is the window's own
 * `section_tipo` (the server narrows the owners to it).
 *
 * Pure, no imports: the native gate test/unit/search_references_leaf_native.test.ts
 * imports it and runs the filter it builds against the server.
 */

/**
 * BUILD_RELATED_RECORDS_FILTER
 * @param {Object} host - The relation_list host record
 * @param {string} host.section_tipo - Host section tipo
 * @param {number|string} host.section_id - Host record id
 * @returns {Object} `{ $and: [ { references: { locators: [ {section_tipo, section_id} ] } } ] }`
 */
export const build_related_records_filter = (host) => ({
	$and: [
		{
			references: {
				locators: [
					{
						section_tipo: host.section_tipo,
						section_id: host.section_id,
					},
				],
			},
		},
	],
}); //end build_related_records_filter

// @license-end

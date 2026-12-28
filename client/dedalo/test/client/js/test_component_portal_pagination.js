// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, before, after, assert, page_globals */
/*eslint no-undef: "error"*/

import {request_failed, response_data} from '../../../core/common/js/api_error.js'
import {data_manager} from '../../../core/common/js/data_manager.js'
import {get_instance} from '../../../core/common/js/instances.js'
import {ui} from '../../../core/common/js/ui.js'
import {max_page_limit} from '../../../core/common/js/sqo_limit.js'
import {stored_entries} from './save_outcome.js'

/**
* TEST_COMPONENT_PORTAL_PAGINATION
* One portal (test80 → test3) through its whole paginated life: link one by one,
* turn pages, show all, reset, unlink, create new records.
*
* The records are created here and swept in after(). The steps are ONE sequence on
* ONE instance: each starts from what the previous one left. Pages are turned
* through the portal's own paginator, never by writing the sqo by hand.
*/

// vars
	const SECTION_TIPO	= 'test3'
	const PORTAL_TIPO	= 'test80'
	const PAGE_LIMIT	= 4
	const RECORD_COUNT	= 10 // three pages: 4, 4, 2

// DOM container
	const component_container = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'component_container',
		parent			: document.getElementById('content')
	})

// api helpers
	const api = async function(body) {
		const api_response = await data_manager.request({body})
		if (request_failed(api_response)) {
			throw new Error(`test_component_portal_pagination: ${body.action} refused: ${api_response.error?.code}`)
		}
		return response_data(api_response)
	}

	const section_source = (section_id=null) => ({
		typo			: 'source',
		type			: 'section',
		model			: 'section',
		tipo			: SECTION_TIPO,
		section_tipo	: SECTION_TIPO,
		section_id		: section_id,
		mode			: 'edit',
		lang			: page_globals.dedalo_data_lang
	})

	const create_record = async function() {
		const section_id = Number(await api({action: 'create', source: section_source()}))
		if (!Number.isInteger(section_id) || section_id < 1) {
			throw new Error('test_component_portal_pagination: create returned no section_id')
		}
		return section_id
	}

	const delete_record = (section_id) => api({
		action	: 'delete',
		source	: Object.assign(section_source(section_id), {delete_mode: 'delete_record'})
	})

	const count_records = async function(section_ids) {
		const answer = await api({
			action			: 'count',
			prevent_lock	: true,
			source			: section_source(),
			sqo				: {
				section_tipo		: [SECTION_TIPO],
				filter_by_locators	: section_ids.map(section_id => ({
					section_tipo	: SECTION_TIPO,
					section_id		: String(section_id)
				}))
			}
		})
		return Number(answer?.total)
	}

	const wait_until = async function(predicate, ms=8000) {
		const started = performance.now()
		while (!predicate()) {
			if (performance.now() - started > ms) {
				return false
			}
			await new Promise(resolve => setTimeout(resolve, 25))
		}
		return true
	}

	const ids_of = (entries) => (entries || []).map(entry => Number(entry.section_id))



describe(`COMPONENT PORTAL PAGINATION TEST`, function() {

	this.timeout(60000);

	let host_id		= null
	let instance	= null
	const record_ids	= [] // the records to link, in link order
	const created_ids	= [] // the records add_new_element creates

	/** The rows on screen. */
	const row_count = () => instance.node.querySelectorAll('.content_data > .section_record').length

	/**
	* Waits until the paginator stands on `page` of `pages`. The portal does not await
	* its paginator's refresh, so the strip can still be the previous one.
	*/
	const paginator_at = async function(page, pages) {
		const paginator = instance.paginator
		const settled = await wait_until(() =>
			paginator.status==='rendered' && paginator.page_number===page && paginator.total_pages===pages
		)
		assert.equal(settled, true,
			`paginator expected on page ${page} of ${pages}, got ${paginator.page_number} of ${paginator.total_pages}`)
	}

	/** Runs a paginator order and waits until the portal shows `expected` (ids, in order). */
	const shows_after = async function(action, expected, page, pages) {
		action()
		const shown = await wait_until(() =>
			instance.status==='rendered'
			&& ids_of(instance.data.entries).join()===expected.join()
			&& row_count()===expected.length
		)
		assert.equal(shown, true,
			`expected records [${expected}], got [${ids_of(instance.data.entries)}] in ${row_count()} rows`)
		await paginator_at(page, pages)
	}




	before(async function() {

		host_id = await create_record()
		for (let i = 0; i < RECORD_COUNT; i++) {
			record_ids.push(await create_record())
		}

		instance = await get_instance({
			model			: 'component_portal',
			tipo			: PORTAL_TIPO,
			section_tipo	: SECTION_TIPO,
			section_id		: host_id,
			mode			: 'edit',
			view			: 'default',
			id_variant		: 'pagination_' + Math.random()
		})
		await instance.build(true)
		instance.rqo.sqo.limit = instance.request_config_object.sqo.limit = PAGE_LIMIT
		await instance.build(true)
		component_container.appendChild(await instance.render())
	});



	after(async function() {

		// one failure must not leave the rest behind: go on, report at the end
		const errors = []
		const attempt = async (callback) => {
			try {
				await callback()
			} catch (error) {
				errors.push(error?.message || String(error))
			}
		}

		if (instance) {
			await attempt(() => instance.destroy(true, true, true))
		}
		// the host first: no locator may outlive its record
		const ids = [...(host_id ? [host_id] : []), ...record_ids, ...created_ids]
		for (const section_id of ids) {
			await attempt(() => delete_record(section_id))
		}
		component_container.innerHTML = ''

		assert.deepEqual(errors, [], 'cleanup errors')
		if (ids.length > 0) {
			assert.equal(await count_records(ids), 0, 'scratch records left behind')
		}
	});



	it(`a new record's portal is empty`, function() {

		assert.equal(ids_of(instance.data.entries).length, 0, 'entries expected empty')
		assert.equal(row_count(), 0, 'no row expected')
		assert.equal(Number(instance.total), 0, 'total expected 0')
	});



	it(`link_record: each link grows the total, the page never passes its limit`, async function() {

		for (let i = 0; i < RECORD_COUNT; i++) {

			const linked = await instance.link_record({
				section_tipo	: SECTION_TIPO,
				section_id		: record_ids[i]
			})

			assert.equal(linked, true, `link ${i + 1} refused`)
			assert.equal(instance.data.pagination.total, i + 1, `total after link ${i + 1}`)
			assert.isAtMost(instance.data.entries.length, PAGE_LIMIT, `page size after link ${i + 1}`)
		}

		// the last link leaves the portal on its last page
		await paginator_at(3, 3)
		assert.equal(instance.paginator.total, RECORD_COUNT, 'paginator total')
	});



	it(`linking a record twice is refused and changes nothing`, async function() {

		const loaded	= ids_of(instance.data.entries)
		const on_page	= record_ids[RECORD_COUNT - 1]
		const off_page	= record_ids[0]
		assert.isTrue(loaded.includes(on_page), 'the last record expected on the loaded page')
		assert.isFalse(loaded.includes(off_page), 'the first record expected on another page')

		// on the loaded page the client refuses it; on another page only the server can
		for (const section_id of [on_page, off_page]) {
			const linked = await instance.link_record({
				section_tipo	: SECTION_TIPO,
				section_id		: section_id
			})
			assert.equal(linked, false, `a duplicate link of ${section_id} was accepted`)
			assert.equal(await api_total(), RECORD_COUNT, `stored total after the duplicate ${section_id}`)
		}
	});



	it(`page turns show each record once, in link order`, async function() {

		// known position first, whatever page the last link left on screen
		await shows_after(() => instance.paginator.paginate(0), record_ids.slice(0, 4), 1, 3)

		await shows_after(() => instance.paginator.navigate_to_next_page(), record_ids.slice(4, 8), 2, 3)

		await shows_after(() => instance.paginator.navigate_to_next_page(), record_ids.slice(8), 3, 3)
		assert.equal(instance.paginator.navigate_to_next_page(), false, 'a page after the last one')

		await shows_after(() => instance.paginator.navigate_to_previous_page(), record_ids.slice(4, 8), 2, 3)
		assert.equal(instance.data.pagination.total, RECORD_COUNT, 'total after paging')
	});



	it(`show_all shows every record, reset_paginator goes back to the first page`, async function() {

		// the limit is read on the request: afterwards the portal holds the one the
		// server applied, whatever was sent
		const limits	= []
		const request	= data_manager.request
		data_manager.request = function(options) {
			const body = options?.body
			if (body?.action==='read' && body.source?.tipo===PORTAL_TIPO) {
				limits.push(body.sqo?.limit)
			}
			return request.call(data_manager, options)
		}
		try {
			await shows_after(() => instance.paginator.show_all(), record_ids, 1, 1)
		} finally {
			data_manager.request = request
		}
		// 'all' is the server's ceiling, never an unbounded 0
		assert.deepEqual(limits, [max_page_limit()], 'limit sent by show all')

		await shows_after(() => instance.paginator.reset_paginator(PAGE_LIMIT), record_ids.slice(0, 4), 1, 3)
	});



	it(`unlink_record removes one locator at a time until the portal is empty`, async function() {

		const remaining = record_ids.slice()
		await shows_after(() => instance.paginator.show_all(), remaining, 1, 1)

		while (remaining.length > 0) {

			const locator = instance.data.entries[0]
			assert.equal(Number(locator?.section_id), remaining[0], 'the first entry is not the expected one')

			assert.equal(await instance.unlink_record(locator), true, `unlink of ${remaining[0]} refused`)
			remaining.shift()

			assert.deepEqual(ids_of(instance.data.entries), remaining, 'entries after unlink')
			assert.equal(Number(instance.total), remaining.length, 'total after unlink')
		}

		assert.equal(row_count(), 0, 'rows left after the last unlink')
		assert.deepEqual(await stored_entries(instance), [], 'locators left in the database')
		// only the links go: the records stay
		assert.equal(await count_records(record_ids), RECORD_COUNT, 'unlink deleted records')
	});



	it(`add_new_element creates a record and links it`, async function() {

		for (let i = 0; i < 2; i++) {

			let added
			try {
				added = await instance.add_new_element(SECTION_TIPO)
			} finally {
				// swept whatever fails from here on
				if (Number(instance.created_section_id) > 0) {
					created_ids.push(Number(instance.created_section_id))
				}
			}
			const section_id = Number(instance.created_section_id)

			assert.equal(added, true, `add ${i + 1} refused`)
			assert.isAbove(section_id, 0, 'created_section_id expected')
			assert.deepEqual(ids_of(instance.data.entries), created_ids, `entries after add ${i + 1}`)
		}

		assert.equal(new Set(created_ids).size, 2, 'two different records expected')
		assert.equal(await count_records(created_ids), 2, 'the created records do not exist')
		assert.deepEqual(ids_of(await stored_entries(instance)), created_ids, 'stored locators')
	});



	/** The server's total for this portal, read by a fresh instance. */
	async function api_total() {
		const reader = await get_instance({
			model			: 'component_portal',
			tipo			: PORTAL_TIPO,
			section_tipo	: SECTION_TIPO,
			section_id		: host_id,
			mode			: 'edit',
			view			: 'default',
			id_variant		: 'pagination_total_' + Math.random()
		})
		try {
			await reader.build(true)
			return Number(reader.data.pagination?.total)
		} finally {
			await reader.destroy(true, true, true)
		}
	}

});//end describe(`COMPONENT PORTAL PAGINATION TEST`



// @license-end

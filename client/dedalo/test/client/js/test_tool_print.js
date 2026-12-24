// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert, before, beforeEach, afterEach */
/*eslint no-undef: "error"*/
'use strict';

/**
 * TEST_TOOL_PRINT
 * Client-side coverage for the visual print-layout tool.
 *
 * The tool's deeper render/open path needs a live caller section (to build its
 * rqo / sqo), a resolved preview record and the lazily-imported flow/canvas
 * engine, none of which is guaranteed in the headless harness. This suite
 * therefore asserts the reliable, fixture-free contract that every tool shares:
 *   - the module exports a constructor named exactly as its model,
 *   - construction seeds the documented instance properties,
 *   - the prototype is wired with the common + tool-specific lifecycle methods.
 *
 * This is the locked client template (layer 1: module-load + construct + wiring).
 */

import {clear_create_holds} from '../../../core/common/js/unknown_outcome.js'
import {load_style, tool_css_url} from '../../../core/common/js/utils/index.js'
import {remove_cell, render_canvas} from '../../../tools/tool_print/js/canvas_tool_print.js'
import {create_new_layout, LAYOUTS_SECTION_TIPO} from '../../../tools/tool_print/js/print_layout_presets.js'
import {get_default_columns, render_box_content} from '../../../tools/tool_print/js/render_box_tool_print.js'
import {create_feedback, do_print, render_print_document} from '../../../tools/tool_print/js/render_tool_print.js'
import {tool_print} from '../../../tools/tool_print/js/tool_print.js'



describe('TOOL_PRINT CLIENT TEST', function() {

	this.timeout(10000)

	it('module exports the tool constructor', function() {
		assert.equal(typeof tool_print, 'function', 'expected tool_print to be a constructor function')
	})

	it('construct seeds the documented instance properties', function() {
		const instance = new tool_print()

		assert.equal(typeof instance, 'object', 'expected instance to be an object')
		// documented null-seeded common + tool-specific properties
		assert.equal(instance.id, null, 'expected id null')
		assert.equal(instance.model, null, 'expected model null')
		assert.equal(instance.mode, null, 'expected mode null')
		assert.equal(instance.node, null, 'expected node null')
		assert.equal(instance.source, null, 'expected source null')
		assert.equal(instance.sqo, null, 'expected sqo null')
		assert.equal(instance.target_section_tipo, null, 'expected target_section_tipo null')
		assert.equal(instance.preview_section_id, null, 'expected preview_section_id null')
		assert.equal(instance.layout, null, 'expected layout null')
		assert.equal(instance.print_root, null, 'expected print_root null')
		assert.equal(instance.canvas_container, null, 'expected canvas_container null')
		assert.equal(instance.current_template_id, null, 'expected current_template_id null')
		// documented non-null seeds
		assert.equal(instance.fill_mode, false, 'expected fill_mode false')
		assert.equal(instance.dirty, false, 'expected dirty false')
		assert.equal(instance.zoom, 1, 'expected zoom 1')
	})

	it('prototype is wired with the lifecycle methods', function() {
		// common lifecycle delegated from tool_common / common
		assert.equal(typeof tool_print.prototype.render, 'function', 'expected render wired')
		assert.equal(typeof tool_print.prototype.destroy, 'function', 'expected destroy wired')
		assert.equal(typeof tool_print.prototype.refresh, 'function', 'expected refresh wired')
		// render mode delegated to render_tool_print
		assert.equal(typeof tool_print.prototype.edit, 'function', 'expected edit wired')
		// reused common helpers
		assert.equal(typeof tool_print.prototype.get_section_elements_context, 'function', 'expected get_section_elements_context wired')
		assert.equal(typeof tool_print.prototype.calculate_component_path, 'function', 'expected calculate_component_path wired')
		assert.equal(typeof tool_print.prototype.on_dragstart, 'function', 'expected on_dragstart wired')
		// tool-specific overrides defined on the module
		assert.equal(typeof tool_print.prototype.init, 'function', 'expected init defined')
		assert.equal(typeof tool_print.prototype.build, 'function', 'expected build defined')
		assert.equal(typeof tool_print.prototype.get_section_id, 'function', 'expected get_section_id defined')
		assert.equal(typeof tool_print.prototype.get_record_ids, 'function', 'expected get_record_ids defined')
		assert.equal(typeof tool_print.prototype.mark_dirty, 'function', 'expected mark_dirty defined')
		assert.equal(typeof tool_print.prototype.on_close_actions, 'function', 'expected on_close_actions defined')
	})

})



// RDA-397: data_manager.request RESOLVES a refusal ({ok:false, error}); read as an empty
// answer it left the loaded list page as "the filter's records", and that was printed.
describe('TOOL_PRINT record ids: a failed read is never the loaded page', function() {

	this.timeout(15000)

	const refusal = () => new Response(
		JSON.stringify({ok: false, request_id: 'rq-print', error: {code: 'request.budget_exceeded', category: 'resource', message: 'zz refused', retryable: false}}),
		{status: 422, headers: {'Content-Type': 'application/json'}}
	)
	const list_tool = () => {
		const self = new tool_print()
		self.preview_section_id = 1
		self.caller = {
			mode	: 'list',
			datum	: {data: [{typo: 'sections', entries: [{section_id: 1}, {section_id: 2}]}]},
			rqo		: {action: 'read', source: {model: 'section', tipo: 'test3', section_tipo: 'test3'}, sqo: {section_tipo: ['test3'], limit: 10}}
		}
		return self
	}

	it('get_record_ids rejects, and do_print prints nothing', async function() {
		const original_fetch	= window.fetch
		const original_print	= window.print
		const original_confirm	= window.confirm
		let reads	= 0
		let printed	= 0
		let asked	= 0
		window.fetch = async (url, init) => {
			if (String(init?.body ?? '').includes('"action":"read"')) {
				reads++
				return refusal()
			}
			return original_fetch(url, init)
		}
		window.print	= () => { printed++ }
		window.confirm	= () => { asked++; return true }
		try {
			let rejected = null
			await list_tool().get_record_ids().catch((error) => { rejected = error })
			assert.equal(rejected?.code, 'request.budget_exceeded', 'expected the refusal, not the loaded ids')
			await do_print(list_tool())
			assert.isAtLeast(reads, 2, 'expected both to have asked the server')
			assert.equal(asked, 0, 'expected no "print N records" question')
			assert.equal(printed, 0, 'expected nothing printed')
		} finally {
			window.fetch	= original_fetch
			window.print	= original_print
			window.confirm	= original_confirm
		}
	})

	it('a filter that matches nothing any more prints nothing and says so (RDA-711)', async function() {
		const saved = {fetch: window.fetch, print: window.print, confirm: window.confirm, alert: window.alert}
		const said	= []
		let printed	= 0
		window.fetch = async () => new Response(
			JSON.stringify({ok: true, request_id: 'rq-print', data: {context: [], data: [{typo: 'sections', entries: []}]}}),
			{status: 200, headers: {'Content-Type': 'application/json'}}
		)
		window.print	= () => { printed++ }
		window.confirm	= () => true
		window.alert	= (text) => { said.push(text) }
		try {
			assert.deepEqual(await list_tool().get_record_ids(), [], 'the empty answer, not the loaded page')
			await do_print(list_tool())
			assert.equal(printed, 0, 'nothing printed')
			assert.lengthOf(said, 1, 'the user is told')
		} finally {
			Object.assign(window, saved)
		}
	})
})



// The print document, laid out for real: static text and one relation table.
describe('TOOL_PRINT document: no line is left under a page edge', function() {

	this.timeout(30000)

	const SECTION	= 'test3'
	const PORTAL	= 'test80'
	const FIELD		= 'test52'
	const lines		= (letter, n) => Array.from({length: n}, (_, i) => `${letter}${String(i + 1).padStart(3, '0')}.`)
	const text_cell	= (id, text) => ({id, width: 0.5, block: {id: 'b_' + id, type: 'static_text', static: {text}}})
	const row_of	= (id, cells) => ({id, kind: 'row', cells})

	// the tool's build waits for its stylesheet before anything is drawn: line breaks,
	// natural heights and cells side by side are its rules, and so are the pages
	before(async function() {
		await load_style(tool_css_url('tool_print'))
	})

	let host = null
	beforeEach(function() {
		host = document.createElement('div')
		host.className = 'wrapper_tool tool_print'
		document.body.appendChild(host)
	})
	afterEach(function() {
		host.remove()
	})

	const print_tool = (rows) => {
		const self = new tool_print()
		self.node = host
		self.preview_section_id = 1
		self.layout = {
			page_defaults	: {format: 'A4', orientation: 'portrait', width_mm: 210, height_mm: 297, margins_mm: {top: 20, right: 20, bottom: 20, left: 20}},
			style_defaults	: {},
			flow			: {rows}
		}
		return self
	}

	/** Every marker ('A012.') that can be READ on the paper: inside its slice and its page's margins. */
	const read_markers = function(root) {
		root.style.position = 'absolute'
		host.appendChild(root)
		const seen = []
		for (const page of root.querySelectorAll('.print_page')) {
			const column	= page.querySelector('.flow_column').getBoundingClientRect().top
			const limit		= column + (297 - 40) * 96 / 25.4
			const walker	= document.createTreeWalker(page, NodeFilter.SHOW_TEXT, null)
			const range		= document.createRange()
			while (walker.nextNode()) {
				const node	= walker.currentNode
				const slice	= node.parentElement.closest('.cell_slice')?.getBoundingClientRect()
				for (const match of node.textContent.matchAll(/[A-Z]\d{3}\./g)) {
					range.setStart(node, match.index)
					range.setEnd(node, match.index + 5)
					const box	= range.getBoundingClientRect()
					const slack	= box.height * 0.35
					if (box.bottom - slack > Math.min(limit, slice?.bottom ?? limit)) continue
					if (slice && box.top + slack < slice.top) continue
					seen.push(match[0])
				}
			}
		}
		root.remove()
		return seen.sort()
	}

	it('a field drilled through a relation, dropped on a cell or on the page, prints that relation (RDA-906)', async function() {
		const self = print_tool([row_of('r1', [{id: 'c1', width: 1, block: {type: 'empty'}}])])
		self.fill_mode = false
		const painted = async (selector) => {
			for (let i = 0; i < 100; i++) {
				const node = host.querySelector(selector)
				if (node) return node
				await new Promise(resolve => setTimeout(resolve, 20))
			}
			throw new Error('not painted: ' + selector)
		}
		const drop_on = (node) => {
			const dataTransfer = new DataTransfer()
			dataTransfer.setData('text/plain', JSON.stringify({
				drag_type	: 'add',
				ddo			: {tipo: FIELD, section_tipo: 'test65', model: 'component_input_text', label: 'Name'},
				path		: [
					{section_tipo: SECTION, component_tipo: PORTAL, model: 'component_portal', name: 'Mint'},
					{section_tipo: 'test65', component_tipo: FIELD, model: 'component_input_text', name: 'Name'}
				]
			}))
			node.dispatchEvent(new DragEvent('drop', {bubbles: true, cancelable: true, dataTransfer}))
		}
		render_canvas(self, host)
		// the chrome of the editor is on the cell once it listens
		drop_on((await painted('.flow_cell .cell_remove')).closest('.flow_cell'))
		await painted('.flow_cell .cell_remove')
		drop_on(await painted('.flow_column'))
		const blocks = self.layout.flow.rows.flatMap(row => row.cells).map(cell => cell.block)
		assert.deepEqual(
			blocks.map(block => [block.component_ref.section_tipo, block.component_ref.tipo, block.table_columns.map(col => col.tipo)]),
			[[SECTION, PORTAL, [FIELD]], [SECTION, PORTAL, [FIELD]]]
		)
	})

	it('two cells taller than a page go on side by side, each line once (RDA-756)', async function() {
		const [left, right] = [lines('A', 150), lines('B', 90)]
		const root = await render_print_document(print_tool([
			row_of('r0', [text_cell('c0', 'C001.')]),
			row_of('r1', [text_cell('c1', left.join('\n')), text_cell('c2', right.join('\n'))]),
			row_of('r2', [text_cell('c3', 'D001.')])
		]), [1])
		assert.isAtLeast(root.querySelectorAll('.print_page').length, 3)
		assert.deepEqual(read_markers(root), [...left, ...right, 'C001.', 'D001.'].sort())
	})

	it('a table row taller than a page goes on, and the rows after it follow (RDA-775)', async function() {
		const rows	= [1, 2, 3].map(section_id => ({section_tipo: SECTION, section_id: String(section_id)}))
		const texts	= [['A001.'], [...lines('B', 900), ...lines('E', 900)], ['C001.']]
		const box	= {
			id				: 'tall_table',
			type			: 'component',
			component_ref	: {model: 'component_portal', tipo: PORTAL, section_tipo: SECTION},
			table_columns	: [{type: 'id', label: 'Id'}, {type: 'component', label: 'Text', tipo: FIELD, section_tipo: [SECTION], model: 'component_input_text'}]
		}
		const self	= print_tool([row_of('r1', [{id: 'c1', width: 1, block: box}])])
		self.fetch_print_datum = async () => {
			self._print_datum = {
				context	: [{tipo: FIELD, section_tipo: SECTION, model: 'component_input_text', type: 'component', mode: 'list', view: 'default', lang: 'lg-nolan', permissions: 1, properties: {}}],
				data	: [
					{tipo: PORTAL, section_tipo: SECTION, section_id: '1', mode: 'list', entries: rows, pagination: {total: 3, limit: 1000, offset: 0}},
					...rows.map((row, i) => ({tipo: FIELD, ...row, mode: 'list', lang: 'lg-nolan', entries: [{id: 1, value: texts[i].join(' ')}]}))
				]
			}
		}
		const root = await render_print_document(self, [1])
		assert.isAtLeast(root.querySelectorAll('.print_page').length, 2)
		assert.deepEqual(read_markers(root), texts.flat().sort())
	})

	it('a paragraph taller than a page, between others, goes on too (RDA-775)', async function() {
		const texts	= [['A001.'], [...lines('B', 900), ...lines('E', 900)], ['C001.']]
		const TEXT	= 'test17'
		const box	= {id: 'tall_text', type: 'component', component_ref: {model: 'component_text_area', tipo: TEXT, section_tipo: SECTION}}
		const self	= print_tool([row_of('r1', [{id: 'c1', width: 1, block: box}]), row_of('r2', [text_cell('c2', 'D001.')])])
		self.fetch_print_datum = async () => {
			self._print_datum = {
				context	: [{tipo: TEXT, section_tipo: SECTION, model: 'component_text_area', type: 'component', mode: 'edit', view: 'print', lang: 'lg-eng', permissions: 1, render_class: 'html', properties: {}, features: {}}],
				data	: [{tipo: TEXT, section_tipo: SECTION, section_id: '1', mode: 'edit', lang: 'lg-eng', entries: [{id: 1, lang: 'lg-eng', value: texts.map(text => `<p>${text.join(' ')}</p>`).join('')}]}]
			}
		}
		const root = await render_print_document(self, [1])
		assert.isAtLeast(root.querySelectorAll('.print_page').length, 2)
		assert.deepEqual(read_markers(root), [...texts.flat(), 'D001.'].sort())
	})

	it('after a print the canvas nodes are the editor\'s again (RDA-736)', async function() {
		const self	= print_tool([row_of('r1', [text_cell('c1', 'A001.')])])
		const block	= self.layout.flow.rows[0].cells[0].block
		const own	= document.createElement('div')
		block.content_node = own
		await render_print_document(self, [1, 2])
		assert.strictEqual(block.content_node, own)
		const cancelled = new AbortController()
		cancelled.abort()
		await render_print_document(self, [1], {signal: cancelled.signal}).catch(() => null)
		assert.strictEqual(block.content_node, own, 'a cancelled print too')
	})

	it('Delete twice on a two-cell row leaves the second cell (RDA-757)', function() {
		const self	= print_tool([row_of('r1', [text_cell('c1', 'A'), text_cell('c2', 'B')])])
		const shown	= []
		self.canvas_container = document.createElement('div')
		host.appendChild(self.canvas_container)
		self.sync_inspector = (selection) => { shown.push(selection) }
		self.sel = {row_id: 'r1', cell_id: 'c1'}
		remove_cell(self, 'r1', 'c1')
		assert.isNull(self.sel, 'nothing is selected')
		assert.deepEqual(shown, [null], 'the inspector shows nothing')
		remove_cell(self, 'r1', 'c1') // the '- cell' button of a stale inspector
		assert.deepEqual(self.layout.flow.rows.map(row => row.cells.map(cell => cell.id)), [['c2']])
	})
})



// RCY-288 review: a creating door that goes on to WRITE this gesture's data
// into the created record must never write it into an EARLIER attempt's record
// (a replayed hold, answered by the ledger): the operator may have used that
// record since, and the notice says this action created nothing. The print
// layout door stands for the class (census: client_unknown_outcome_save).
describe('TOOL_PRINT create_new_layout: an EARLIER creation is never written into', function() {

	this.timeout(15000)

	const envelope = (status, body) => new Response(JSON.stringify(body), {status, headers: {'Content-Type': 'application/json'}})
	const parse = (init) => {
		try { return JSON.parse(init?.body ?? 'null') } catch (_e) { return null }
	}
	const fake_self = { target_section_tipo : ['test3'] }

	it('a replay the ledger answers from the earlier call writes NOTHING into that record', async function() {

		const original_fetch = window.fetch
		const creates = []
		const writes = []
		window.fetch = async (url, init) => {
			const body = parse(init)
			if (body?.action==='create' && body?.source?.section_tipo===LAYOUTS_SECTION_TIPO) {
				// the automatic settle's probe: still running, the hold stays
				if (body.idempotency_probe===true) {
					return envelope(409, {ok: false, request_id: 'rq-lp', ledger_generation: 'gen-l', error: {code: 'idempotency.in_progress', message: 'in_progress', retryable: false}})
				}
				creates.push(body)
				return creates.length===1
					? envelope(409, {ok: false, request_id: 'rq-l1', ledger_generation: 'gen-l', error: {code: 'idempotency.in_progress', message: 'in_progress', retryable: false}})
					: envelope(200, {ok: true, request_id: 'rq-l2', ledger_generation: 'gen-l', idempotent_replay: true, data: 987654})
			}
			if (body?.action==='save') {
				writes.push(body)
				return envelope(200, {ok: true, request_id: 'rq-lw', data: null})
			}
			// a read of the earlier record (the door building its component) is
			// recorded and served for real, as the CONTROL's read is
			if (JSON.stringify(body ?? '').includes('987654')) {
				writes.push(body)
			}
			return original_fetch(url, init)
		}
		try {
			assert.isFalse(await create_new_layout({ self: fake_self, name: 'rcy288 earlier', layout: {} }), 'unknown outcome: held')
			assert.isNull(await create_new_layout({ self: fake_self, name: 'rcy288 later', layout: {} }), 'the earlier record is not this gesture\'s: null, not the false of a failure (no \u2715 Error)')
			assert.lengthOf(creates, 2)
			assert.strictEqual(creates[1].idempotency_key, creates[0].idempotency_key, 'replayed under its key')
			assert.deepEqual(writes, [], 'nothing read for, or written into, the earlier record')
		} finally {
			window.fetch = original_fetch
			clear_create_holds()
		}
	})

	it('the Save button says nothing for the earlier record (the page notice does), an error for a failure, saved for a record', function() {
		assert.strictEqual(create_feedback(null), 'none', 'no \u2715 Error beside the earlier-record notice')
		assert.strictEqual(create_feedback(false), 'error')
		assert.strictEqual(create_feedback('876543'), 'ok')
	})

	it('CONTROL: a fresh creation writes its layout into its own record', async function() {

		const original_fetch = window.fetch
		const writes = []
		window.fetch = async (url, init) => {
			const body = parse(init)
			if (body?.action==='create' && body?.source?.section_tipo===LAYOUTS_SECTION_TIPO) {
				return envelope(200, {ok: true, request_id: 'rq-l3', ledger_generation: 'gen-l', data: 876543})
			}
			if (body?.action==='save') {
				writes.push(body)
				return envelope(200, {ok: true, request_id: 'rq-l4', data: null})
			}
			return original_fetch(url, init)
		}
		try {
			assert.strictEqual(await create_new_layout({ self: fake_self, name: 'rcy288 fresh', layout: {} }), 876543)
			assert.sameMembers(writes.map(w => w.source.tipo), ['dd625', 'dd654'], 'the layout blob and its owner are saved; an absent dd640 is private')
			for (const write of writes) assert.include(JSON.stringify(write), '876543', 'into its own record')
		} finally {
			window.fetch = original_fetch
			clear_create_holds()
		}
	})
})


// RDA-091: a portal may point at SEVERAL sections. Each printed row is read from
// its OWN record's section: the same section_id in the column's first section is
// another record, and its value was printed on this row.
describe('TOOL_PRINT relation table over two target sections', function() {

	this.timeout(15000)

	const SECTION_A	= 'test3'
	const SECTION_B	= 'test65'
	const PORTAL	= 'test80'
	const FIELD		= 'test52'	// served by both sections
	const FIELD_A	= 'test17'	// served by section A only
	const ROWS		= [
		{ section_tipo: SECTION_B, section_id: '12' },
		{ section_tipo: SECTION_A, section_id: '12' }
	]

	const envelope = (data) => new Response(JSON.stringify({ok: true, request_id: 'rq-p', data}), {status: 200, headers: {'Content-Type': 'application/json'}})

	/** Renders one portal box; returns every request body it sent. */
	const render_with = async function(print_datum) {
		const original_fetch = window.fetch
		const bodies = []
		window.fetch = async (_url, init) => {
			const body = JSON.parse(init?.body ?? 'null')
			bodies.push(body)
			return envelope(body?.action==='read_raw' ? [ROWS] : {context: [], data: []})
		}
		const box = {
			id				: 'rda091',
			type			: 'component',
			component_ref	: {model: 'component_portal', tipo: PORTAL, section_tipo: SECTION_A},
			content_node	: document.createElement('div'),
			table_columns	: [
				{type: 'id', label: 'Id'},
				{type: 'component', label: 'Both', tipo: FIELD, section_tipo: [SECTION_A, SECTION_B], model: 'component_input_text'},
				{type: 'component', label: 'Only A', tipo: FIELD_A, section_tipo: [SECTION_A], model: 'component_input_text'}
			]
		}
		const self = {
			fill_mode			: true,
			preview_section_id	: 1,
			caller				: {rqo: {action: 'read', source: {model: 'section', section_tipo: SECTION_A, tipo: SECTION_A}}},
			_print_datum		: print_datum
		}
		try {
			await render_box_content(self, box)
		} finally {
			window.fetch = original_fetch
		}
		return {bodies, box}
	}

	/** 'section/id' of every single-record read of a component. */
	const cells_asked = (bodies, tipo) => bodies
		.filter(body => body?.source?.tipo===tipo && body.source.section_id)
		.map(body => `${body.source.section_tipo}/${body.source.section_id}`)

	const portal_datum = {
		context	: [],
		data	: [{tipo: PORTAL, section_tipo: SECTION_A, section_id: '1', mode: 'list', entries: ROWS}]
	}

	it('the default columns keep every section, whichever section the first row is in', function() {
		const component = {
			context	: {request_config: [{
				sqo		: {section_tipo: [{tipo: SECTION_A}, {tipo: SECTION_B}]},
				show	: {ddo_map: [
					{tipo: FIELD, label: 'Both', section_tipo: [SECTION_A, SECTION_B], model: 'component_input_text'},
					{tipo: FIELD_A, label: 'Only A', section_tipo: SECTION_A, model: 'component_input_text'},
					{tipo: 'test99', label: 'Paired to the parent', section_tipo: 'test2', model: 'component_input_text'}
				]}
			}]},
			data	: {entries: ROWS}
		}
		assert.deepEqual(
			get_default_columns(component).map(col => [col.type, col.tipo, col.section_tipo]),
			[['id', undefined, undefined], ['component', FIELD, [SECTION_A, SECTION_B]], ['component', FIELD_A, [SECTION_A]]]
		)
	})

	it('a row is read from its own section, never from the column\'s first one', async function() {
		const {bodies, box} = await render_with(portal_datum)

		assert.lengthOf(bodies.filter(body => body.action==='read_raw'), 0, 'the rows already read are kept')
		assert.lengthOf(box._table_render.entries, 2)
		// one bulk read per section, each over its own records
		assert.deepEqual(
			bodies.filter(body => body.sqo?.filter_by_locators).map(body => [
				body.sqo.section_tipo,
				body.sqo.filter_by_locators.map(l => `${l.section_tipo}/${l.section_id}`),
				body.show.ddo_map.map(ddo => ddo.tipo)
			]),
			[
				[[SECTION_B], [`${SECTION_B}/12`], [FIELD]],
				[[SECTION_A], [`${SECTION_A}/12`], [FIELD, FIELD_A]]
			]
		)
		assert.deepEqual(cells_asked(bodies, FIELD), [`${SECTION_B}/12`, `${SECTION_A}/12`])
		assert.deepEqual(cells_asked(bodies, FIELD_A), [`${SECTION_A}/12`], 'blank on the row of a section without it')
	})

	it('a relation the bulk read brings cut is read whole, or ends saying how much is shown (RDA-735)', async function() {
		const cut = (entries, total) => ({
			context	: [],
			data	: [{tipo: PORTAL, section_tipo: SECTION_A, section_id: '1', mode: 'list', entries, pagination: {total, limit: 1, offset: 0}}]
		})
		const {bodies, box} = await render_with(cut(ROWS.slice(0, 1), 2))
		assert.lengthOf(bodies.filter(body => body.action==='read_raw'), 1, 'the rest is asked for')
		assert.lengthOf(box._table_render.entries, 2)
		assert.isNull(box.content_node.querySelector('.table_cut'), 'nothing missing, nothing said')

		const short = await render_with(cut(ROWS.slice(0, 1), 5))
		assert.include(short.box.content_node.querySelector('.table_cut').textContent, '2 / 5')
	})

	it('without a bulk read, the stored locators of every section are the rows', async function() {
		const {bodies, box} = await render_with(null)

		const raw = bodies.filter(body => body.action==='read_raw')
		assert.lengthOf(raw, 1)
		assert.deepEqual([raw[0].options.type, raw[0].options.tipo], ['component', PORTAL])
		assert.deepEqual(box._table_render.entries, ROWS.map(({section_id, section_tipo}) => ({section_id, section_tipo})))
	})
})

// @license-end

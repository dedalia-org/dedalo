// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert */
/*eslint no-undef: "error"*/
'use strict';

/**
* TEST_CLIENT_XSS_ESCAPES
* A RECORD / USER value is TEXT at the sinks CodeQL found (alert 7930, alert 7940, alert 7941)
* and at the speaker binding dialog of tool_transcription (people records),
* the autocomplete filter checkboxes (filter_by_list labels = target records)
* and the ontology parser's list (registry tld, hierarchy13 typology names) (RCD-41),
* and tool_transcription's Record selector (the referencing record's values, RCY-305),
* and a query-string / typed-query key cannot re-parent an object (alert 8032,
* alert 8033, alert 8105).
*
* WHY THESE ASSERTIONS. Each case drives the SHIPPED code path with the payload
* `<img src=x onerror=…>` and asserts the outcome in the DOM: no <img> element
* exists and the exact payload is the node's textContent. A sink that went
* back to inner_html / innerHTML concatenation parses the payload into an
* <img> and fails here (the static census is render_escape_tripwire's).
* Backend-free: no request leaves the page.
*/

import {vector_editor} from '../../../core/component_image/js/vector_editor.js'
import {search} from '../../../core/search/js/search.js'
import {extract_node_fields} from '../../../core/section/js/build_graph_data.js'
import {url_vars_to_object} from '../../../core/common/js/utils/index.js'
import {service_autocomplete} from '../../../core/services/service_autocomplete/js/service_autocomplete.js'
import {execute_search_render, render_filters_selector} from '../../../core/services/service_autocomplete/js/view_default_autocomplete.js'
import {render_ontologies_list, paint_status} from '../../../tools/tool_ontology_parser/js/render_tool_ontology_parser.js'
import {tool_transcription} from '../../../tools/tool_transcription/js/tool_transcription.js'
import {render_related_list} from '../../../tools/tool_transcription/js/render_tool_transcription.js'
import {ui} from '../../../core/common/js/ui.js'



const XSS = '<img src=x onerror="window.__xss_fired=true">'



describe('CLIENT XSS ESCAPES (record values are text)', function() {

	this.timeout(10000)

	it('vector_editor: a layer named with markup renders as TEXT in the delete dialog (alert 7930)', async function() {

		const editor = new vector_editor()
		editor.stage = {
			getCurrentDrawing	: () => ({ getLayerName : () => 'layer_2' }),
			clearSelection		: () => {},
			setCurrentLayer		: () => {}
		}
		editor.active_layer = { layer_id : 1 }
		const self = { id : 'xss_vector_' + Date.now(), events_tokens : [], ar_layers : [] }

		const layer_li = editor.render_layer_row(self, {
			layer_id		: 2,
			name			: 'layer_2',
			user_layer_name	: XSS
		})
		document.body.appendChild(layer_li)

		let body = null
		try {
			layer_li.querySelector('.layer_delete').click()
			body = document.querySelector('.content.delete_layer')
			assert.ok(body, 'the delete dialog body expected in the document')
			assert.equal(body.querySelector('img'), null, 'the layer name must not be parsed as markup')
			assert.ok(body.textContent.includes('Layer: ' + XSS), 'the exact layer name expected as text')
			assert.equal(window.__xss_fired, undefined, 'no payload may run')
		} finally {
			// close the modal the click opened, and the row
			const modal = (body && body.closest('dd-modal')) || window.modal || null
			if (modal) {
				if (typeof modal.close==='function') await modal.close()
				if (modal.isConnected) modal.remove()
			}
			layer_li.remove()
			editor.destroy()
		}
	})

	it('render_search: a filter path name with markup is prepended as TEXT (alert 7940)', async function() {

		const self = new search()
		self.id					= 'xss_search_' + Date.now()
		self.ar_instances		= []
		self.model_node_counter	= 0
		self.events_tokens		= []
		// no backend: the row renders its 'Invalid component' fallback
		self.get_component_instance = async () => null

		const parent_div = document.createElement('div')
		const label_add = document.createElement('span')
		label_add.className = 'label_add'
		label_add.innerHTML = '<b class="own">own</b>'
		parent_div.appendChild(label_add)
		document.body.appendChild(parent_div)

		try {
			const path = [
				{ name : XSS, section_tipo : 'test3', component_tipo : 'test80', model : 'component_portal' },
				{ name : 'leaf', section_tipo : 'test3', component_tipo : 'test52', model : 'component_input_text' }
			]
			const result = await self.build_search_component({
				parent_div	: parent_div,
				path_plain	: JSON.stringify(path),
				section_id	: 'xss_row'
			})
			assert.equal(result, true, 'precondition: the row builds')
			assert.equal(label_add.querySelector('img'), null, 'the path name must not be parsed as markup')
			assert.ok(label_add.textContent.startsWith(XSS + ' '), 'the exact path name expected as leading text')
			assert.ok(label_add.querySelector('b.own'), 'the label\'s own markup survives (no innerHTML round-trip)')
			assert.equal(window.__xss_fired, undefined, 'no payload may run')
		} finally {
			parent_div.remove()
		}
	})

	it('build_graph_data: a field value is reduced to its text (one parse, entities decoded) (alert 7941)', function() {

		const datum = {
			context	: [],
			data	: [{
				section_tipo	: 'test3',
				section_id		: 1,
				tipo			: 'test52',
				debug_model		: 'component_input_text',
				entries			: ['a &amp; <b>b</b>']
			}]
		}
		const fields = extract_node_fields(datum, 'test3', 1, {})
		assert.equal(fields.length, 1)
		// the old regex strip left the entity encoded: 'a &amp; b'
		assert.equal(fields[0].value, 'a & b', 'the value expected as decoded text')
	})

	it('url_vars_to_object: a __proto__ key is an ordinary own key (alert 8032/alert 8033)', function() {

		const vars = url_vars_to_object('?__proto__=a&__proto__=b&x=1')
		assert.equal(Object.getPrototypeOf(vars), Object.prototype, 'the object must keep its prototype')
		assert.ok(Object.prototype.hasOwnProperty.call(vars, '__proto__'), '__proto__ expected as an own key')
		assert.deepEqual(Object.getOwnPropertyDescriptor(vars, '__proto__').value, ['a', 'b'])
		assert.equal(vars.x, '1')
	})

	it('service_autocomplete: a typed "__proto__" query is an ordinary cache key on the SHIPPED search path (alert 8105)', async function() {

		// The real search→cache→render path (execute_search_render) on a real
		// service instance; only the network call is stubbed. With bracket access
		// (`search_cache[q]`) the FIRST lookup of '__proto__' already "hits" the
		// object's prototype (no request is made) and the write re-parents the
		// cache — both fail below.
		const service = new service_autocomplete()
		assert.ok(service.search_cache instanceof Map, 'precondition: the constructor builds a Map')
		const datalist		= document.createElement('ul')
		const search_input	= document.createElement('input')
		service.datalist	= datalist
		service._search_seq	= 1
		let requests = 0
		const answer = { context : [], data : [] }
		service.autocomplete_search = async function() {
			requests++
			return { ok : true, data : answer, result : answer }
		}
		const search = () => execute_search_render(service, {
			q				: '__proto__',
			my_seq			: 1,
			loading_label	: null,
			spinner			: null,
			search_input	: search_input
		})

		await search()
		assert.equal(requests, 1, 'the first "__proto__" search must reach the source (no phantom cache hit)')
		assert.equal(Object.getPrototypeOf(service.search_cache), Map.prototype, 'the cache keeps its prototype')
		assert.equal(service.search_cache.get('__proto__'), answer, 'the answer is cached under the typed key')
		await search()
		assert.equal(requests, 1, 'the repeated search is served from the cache')
	})

	it('service_autocomplete: a filter_by_list datalist label (a target RECORD value) and a section label are TEXT (RCD-41)', function() {

		const id_base	= 'xss_filters_' + Date.now()
		const self		= {
			id_base					: id_base,
			list_name				: 'xss_sections',
			ar_search_section_tipo	: ['test3'],
			request_config_object	: { sqo : { section_tipo : [{ tipo : 'test3', label : 'S ' + XSS }] } },
			ar_filter_by_list		: [],
			rqo_search				: { sqo_options : { filter_by_list : [{
				// a text-class filter component: its labels are escaped
				context		: { section_tipo : 'test3', tipo : 'test88', label : 'F', render_class : 'text' },
				datalist	: [{ section_id : 1, label : XSS, value : { section_tipo : 'test3', section_id : 1 } }]
			}, {
				// no class on the context at all: the escaper's default is text
				context		: { section_tipo : 'test3', tipo : 'test89', label : 'N' },
				datalist	: [{ section_id : 2, label : '<b>two</b>', value : { section_tipo : 'test3', section_id : 2 } }]
			}, {
				// an html-class FILTER component: its class says nothing about the
				// label (built from the TARGET section's show ddos) — still text
				context		: { section_tipo : 'test3', tipo : 'test17', label : 'H', render_class : 'html' },
				datalist	: [{ section_id : 3, label : '<em>three</em>', value : { section_tipo : 'test3', section_id : 3 } }]
			}] } }
		}
		const container = render_filters_selector(self)
		document.body.appendChild(container)
		try {
			const labels = [...container.querySelectorAll('li:not(.all_selector) > label')]
			assert.equal(labels.length, 4, 'one section + three datalist options')
			assert.equal(container.querySelector('img'), null, 'no record label may be parsed as markup')
			assert.equal(labels[0].textContent, 'S ' + XSS, 'the exact section label expected as text')
			assert.equal(labels[1].textContent, XSS, 'the exact datalist label expected as text')
			assert.ok(labels[1].querySelector('input[type=checkbox]'), 'the checkbox still sits in its label')
			assert.equal(labels[2].querySelector('b'), null, 'a text-class label never becomes an element')
			assert.equal(labels[2].textContent, '<b>two</b>')
			assert.equal(labels[3].querySelector('em'), null, 'the filter component class never makes a record label markup')
			assert.equal(labels[3].textContent, '<em>three</em>')
			assert.equal(window.__xss_fired, undefined, 'no payload may run')
		} finally {
			container.remove()
			localStorage.removeItem('service_autocomplete_unticked_' + id_base)
		}
	})

	it('tool_ontology_parser: a tld, an ontology name and a typology name with markup are TEXT in the list (RCD-41)', function() {

		const self = {
			selected_ontologies	: [],
			ontologies			: [
				{ tld : XSS, name : 'plain | x', typology_id : 'zzxss_typology', typology_name : XSS },
				{ tld : 'zzxss', name : XSS + ' | rest', typology_id : 'zzxss_typology', typology_name : XSS }
			]
		}
		const { fragment, groups } = render_ontologies_list(self)
		const holder = document.createElement('div')
		holder.appendChild(fragment)
		document.body.appendChild(holder)
		try {
			assert.equal(groups.length, 1, 'one typology group')
			assert.equal(holder.querySelector('img'), null, 'no record value may be parsed as markup')
			assert.equal(groups[0].label.textContent, XSS, 'the exact typology name expected as text')
			const items = groups[0].items
			assert.equal(items.length, 2)
			const by_tld = (tld) => items.find(el => el.tld===tld).label
			assert.ok(by_tld(XSS).textContent.startsWith(XSS), 'the exact tld expected as text')
			assert.equal(by_tld('zzxss').querySelector('.item_label_name').textContent, XSS, 'the exact name expected as text')
			assert.equal(window.__xss_fired, undefined, 'no payload may run')
		} finally {
			holder.remove()
		}
	})

	it('tool_ontology_parser: a registry tld with markup is TEXT in the status checklist (RCD-41)', async function() {

		const self = {
			selected_ontologies	: ['zzxss'],
			get_tool_label		: () => null,
			inspect_ontologies	: async () => ({ ok : true, data : { states : [
				{ tld : XSS, inSync : true, matrixNodes : 1, mainNodeOk : true, drift : [] }
			] } })
		}
		const container = document.createElement('div')
		document.body.appendChild(container)
		try {
			await paint_status(self, container)
			const label = container.querySelector('.status_checks .check_label')
			assert.ok(label, 'the tld check line is painted')
			assert.equal(container.querySelector('img'), null, 'no record value may be parsed as markup')
			assert.equal(label.textContent, XSS, 'the exact tld expected as text')
			assert.equal(window.__xss_fired, undefined, 'no payload may run')
		} finally {
			container.remove()
		}
	})

	it('tool_transcription: a person name / role with markup is TEXT in the speaker binding dialog', async function() {

		const self = Object.create(tool_transcription.prototype)
		self.get_tool_label				= () => null
		self.transcription_component	= { data : {}, tags_to_html : () => '' }

		const opened = self.assign_speakers({
			value	: '[TC_00:00:01.000_TC][person-a-1-P1-data::data] hello',
			persons	: [{ full_name : XSS, role : XSS, tag : '[person-a-2-X-data::data]', data : {} }]
		})
		const body = document.querySelector('.transcription_speakers_map')
		try {
			assert.ok(body, 'the speaker dialog expected in the document')
			const options = [...body.querySelectorAll('option')]
			assert.equal(options.length, 2, 'the unassigned option plus the one person')
			assert.equal(body.querySelector('img'), null, 'the person must not be parsed as markup')
			assert.equal(options[1].textContent, XSS + ' (' + XSS + ')', 'the exact name (role) expected as text')
			assert.equal(window.__xss_fired, undefined, 'no payload may run')
		} finally {
			const modal = (body && body.closest('dd-modal')) || window.modal || null
			if (modal && typeof modal.close==='function') await modal.close()
			if (modal && modal.isConnected) modal.remove()
		}
		assert.equal(await opened, null, 'closing the dialog binds nothing')
	})

	it('tool_transcription: the speaker badge keeps the tag image and nothing else its tag carries (SEC7-041)', async function() {

		// What a person tag stored inside an attribute becomes once parsed: live markup around the image.
		const parsed = '<style>body{display:none}</style><form action="/x"><img src="/dedalo/x.svg" class="person" alt="P1" '
			+ 'onerror="window.__xss_fired=true" style="position:fixed"><input name="p"></form>' + XSS
		const self = Object.create(tool_transcription.prototype)
		self.get_tool_label				= () => null
		self.transcription_component	= { data : {}, tags_to_html : () => parsed }

		const opened = self.assign_speakers({
			value	: '[TC_00:00:01.000_TC][person-a-1-P1-data::data] hello',
			persons	: [{ full_name : 'Ana', role : 'informant', tag : '[person-a-2-X-data::data]', data : {} }]
		})
		const body = document.querySelector('.transcription_speakers_map')
		try {
			assert.ok(body, 'the speaker dialog expected in the document')
			const badges = [...body.querySelectorAll('.speaker_label')]
			assert.equal(badges.length, 1, 'one badge per speaker tag')
			assert.deepEqual([...badges[0].children].map(el => el.tagName), ['IMG'], 'the image alone expected')
			assert.deepEqual(badges[0].firstChild.getAttributeNames().sort(), ['alt','class','src'], 'its harmless attributes alone')
			assert.equal(body.querySelector('style, form, input'), null, 'no other element of the tag may reach the page')
			assert.equal(window.__xss_fired, undefined, 'no payload may run')
		} finally {
			const modal = (body && body.closest('dd-modal')) || window.modal || null
			if (modal && typeof modal.close==='function') await modal.close()
			if (modal && modal.isConnected) modal.remove()
		}
		assert.equal(await opened, null, 'closing the dialog binds nothing')
	})

	it('tool_transcription: a referencing record value with markup is TEXT in the Record selector (RCY-305)', function() {

		const self = {
			get_tool_label	: () => null,
			relation_list	: {
				context	: [{ section_tipo : 'test3', label : 'Test' }],
				data	: [
					{ typo : 'sections', value : [{ section_tipo : 'test3', section_id : 7 }] },
					{ section_tipo : 'test3', section_id : 7, value : XSS }
				]
			}
		}
		const holder = document.createElement('div')
		holder.appendChild(render_related_list(self))
		document.body.appendChild(holder)
		try {
			const option = holder.querySelector('select.selector option')
			assert.ok(option, 'the record option expected')
			assert.equal(holder.querySelector('img'), null, 'the record value must not be parsed as markup')
			assert.equal(option.textContent, 'Test | 7 | ' + XSS, 'the exact label expected as text')
			assert.equal(window.__xss_fired, undefined, 'no payload may run')
		} finally {
			holder.remove()
		}
	})

	it('ui.confirm: a string header AND a string body are TEXT, never parsed', async function() {

		const pending = ui.confirm({ header : 'Duplicate ' + XSS, body : 'Delete the restore point ' + XSS + '?' })
		const header = document.querySelector('dd-modal .header .label') || [...document.querySelectorAll('.header .label')].pop()
		const modal_node = header ? header.closest('dd-modal') : null
		const body = modal_node
			? modal_node.querySelector('.body.content')
			: [...document.querySelectorAll('.body.content')].pop()
		try {
			assert.ok(header, 'the confirm header expected in the document')
			assert.equal(header.querySelector('img'), null, 'the header must not be parsed as markup')
			assert.ok(header.textContent.includes('Duplicate ' + XSS), 'the exact header expected as text')
			assert.ok(body, 'the confirm body expected in the document')
			assert.equal(body.querySelector('img'), null, 'the body must not be parsed as markup')
			assert.equal(body.textContent, 'Delete the restore point ' + XSS + '?', 'the exact body expected as text')
			assert.equal(window.__xss_fired, undefined, 'no payload may run')
		} finally {
			const modal = (header && header.closest('dd-modal')) || window.modal || null
			if (modal && typeof modal.close==='function') await modal.close()
			if (modal && modal.isConnected) modal.remove()
		}
		assert.equal(await pending, false, 'a dismissed confirm resolves false')
	})
})

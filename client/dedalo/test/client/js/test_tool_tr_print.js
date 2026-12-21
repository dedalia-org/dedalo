// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert, before, after */
/*eslint no-undef: "error"*/
'use strict';

/**
 * TEST_TOOL_TR_PRINT
 * Client-side coverage for the transcription print tool.
 *
 * The tool's deeper render/open path needs a host section with a live
 * component_text_area (the transcription component), the caller instance, and
 * page_globals.dedalo_projects_default_langs, none of which is guaranteed in the
 * headless harness. This suite therefore asserts the reliable, fixture-free
 * contract that every tool shares:
 *   - the module exports a constructor named exactly as its model,
 *   - construction seeds the documented instance properties,
 *   - the prototype is wired with the common + tool-specific lifecycle methods.
 *
 * This is the locked client template (layer 1: module-load + construct + wiring).
 */

import {ApiError} from '../../../core/common/js/api_error.js'
import {data_manager} from '../../../core/common/js/data_manager.js'
import {component_text_area} from '../../../core/component_text_area/js/component_text_area.js'
import {render_build_error, render_default} from '../../../tools/tool_tr_print/js/render_tool_tr_print.js'
import {tool_tr_print} from '../../../tools/tool_tr_print/js/tool_tr_print.js'



describe('TOOL_TR_PRINT CLIENT TEST', function() {

	this.timeout(10000)

	it('module exports the tool constructor', function() {
		assert.equal(typeof tool_tr_print, 'function', 'expected tool_tr_print to be a constructor function')
	})

	it('construct seeds the documented instance properties', function() {
		const instance = new tool_tr_print()

		assert.equal(typeof instance, 'object', 'expected instance to be an object')
		// documented null-seeded common + tool-specific properties
		assert.equal(instance.id, null, 'expected id null')
		assert.equal(instance.model, null, 'expected model null')
		assert.equal(instance.mode, null, 'expected mode null')
		assert.equal(instance.node, null, 'expected node null')
		assert.equal(instance.ar_instances, null, 'expected ar_instances null')
		assert.equal(instance.status, null, 'expected status null')
		assert.equal(instance.type, null, 'expected type null')
		assert.equal(instance.source_lang, null, 'expected source_lang null')
		assert.equal(instance.target_lang, null, 'expected target_lang null')
		assert.equal(instance.langs, null, 'expected langs null')
		assert.equal(instance.caller, null, 'expected caller null')
		assert.equal(instance.transcription_component, null, 'expected transcription_component null')
	})

	it('prototype is wired with the lifecycle methods', function() {
		// common lifecycle delegated from tool_common / common
		assert.equal(typeof tool_tr_print.prototype.render, 'function', 'expected render wired')
		assert.equal(typeof tool_tr_print.prototype.destroy, 'function', 'expected destroy wired')
		assert.equal(typeof tool_tr_print.prototype.refresh, 'function', 'expected refresh wired')
		// render mode delegated to render_tool_tr_print
		assert.equal(typeof tool_tr_print.prototype.edit, 'function', 'expected edit wired')
		// tool-specific overrides defined on the module
		assert.equal(typeof tool_tr_print.prototype.init, 'function', 'expected init defined')
		assert.equal(typeof tool_tr_print.prototype.build, 'function', 'expected build defined')
		assert.equal(typeof tool_tr_print.prototype.load_relation_list, 'function', 'expected load_relation_list defined')
		assert.equal(typeof tool_tr_print.prototype.tags_to_html, 'function', 'expected tags_to_html defined')
		assert.equal(typeof tool_tr_print.prototype.build_subtitles, 'function', 'expected build_subtitles defined')
	})

	/**
	 * THE REFUSED FEED IS SHOWN, NEVER A HANG (T0-3, 2026-11-10). get_tags_info
	 * used to never settle on a failed call, so a user the server refused saw
	 * a blank tool forever. The request is stubbed (no server): the refusal is
	 * the envelope data_manager hands back for a 403.
	 */
	describe('a refused get_tags_info', function() {

		const refusal = new ApiError({
			code		: 'perm.denied',
			status		: 403,
			message		: 'Permission denied',
			request_id	: 'req-tr-print-test',
			source		: 'envelope'
		})

		let original_request = null
		before(() => {
			original_request = data_manager.request
		})
		after(() => {
			data_manager.request = original_request
		})

		it('get_tags_info REJECTS with the ApiError (it does not hang)', async function() {
			data_manager.request = async () => ({ok: false, error: refusal, data: null})
			const text_area = new component_text_area()
			Object.assign(text_area, {section_tipo: 'test3', section_id: 1, tipo: 'test17', lang: 'lg-spa'})

			// a hang would time out the race; a resolve would be wrong
			const outcome = await Promise.race([
				text_area.get_tags_info(['index']).then(
					(value) => ({settled: 'resolved', value}),
					(error) => ({settled: 'rejected', error})
				),
				new Promise((resolve) => setTimeout(() => resolve({settled: 'hung'}), 2000))
			])
			assert.equal(outcome.settled, 'rejected', 'expected the refused call to reject')
			assert.equal(outcome.error, refusal, 'expected the response ApiError itself')
		})

		it('get_tags_info still RESOLVES with the payload on success (control)', async function() {
			data_manager.request = async () => ({ok: true, data: {tags_index: []}})
			const text_area = new component_text_area()
			Object.assign(text_area, {section_tipo: 'test3', section_id: 1, tipo: 'test17', lang: 'lg-spa'})
			const value = await text_area.get_tags_info(['index'])
			assert.deepEqual(value, {tags_index: []})
		})

		it('the tool renders the refusal (error text + request id), not a transcript', function() {
			const tool = new tool_tr_print()
			tool.error = refusal
			const node = render_build_error(tool)
			const alert = node.querySelector('.error_alert')
			assert.ok(alert, 'expected an .error_alert node')
			assert.ok(alert.textContent.length > 0, 'expected a message')
			assert.ok(node.classList.contains('build_error'), 'expected the build_error marker')
			assert.equal(node.querySelector('.right_container_text'), null, 'expected no transcript body')
		})

		it('edit() with a build error returns the error content (render_level content)', async function() {
			const tool = new tool_tr_print()
			tool.error = new Error('boom')
			const node = await tool.edit({render_level: 'content'})
			assert.ok(node.classList.contains('build_error'), 'expected the error content')
			assert.equal(node.querySelector('.error_alert').textContent, 'boom')
		})
	})

	/**
	 * THE DEFAULT VIEW IS MARKUP BUILT FROM THREE SOURCES (RCZ-094): the transcription
	 * (rich text, sanitized on save) and, put INTO it, a person's name and a note's title —
	 * plain text fields nobody sanitizes. They must be read as text.
	 */
	describe('the Default view', function() {

		const person	= {section_tipo: 'test3', section_id: 5, component_tipo: 'test52'}
		const note		= {section_tipo: 'test3', section_id: 6, component_tipo: 'test17'}
		const payload	= (locator) => JSON.stringify(locator).replace(/"/g, "'")
		const PERSON	= `[person-a-1-Ana-data:${payload(person)}:data]`
		const NOTE		= `[note-a-1-1-data:${payload(note)}:data]`

		// the view in the page, as the tool shows it
		// the note as the server sends it: each text field with the render class of the
		// component its ddo reads (tags_info.ts noteRenderClass) — rich-text body, plain title
		const RICH_BODY = {title: 'text', body: 'html'}
		const show_default = (raw_data, {full_name='Ana', title='A title', body='A body', render_class=RICH_BODY}={}) => {
			const host = document.createElement('div')
			host.append(...render_default({
				ar_raw_data				: [{value: raw_data}],
				tags_info				: {tags_index: [], tags_notes: [null, {data: note, title: [title], body: [body], ...(render_class ? {render_class} : {})}]},
				transcription_component	: {
					context	: {render_class: 'html'},
					data	: {tags_persons: [{data: person, full_name}]}
				}
			}))
			return host
		}

		for (const hostile of ['<b>x</b>', '<meta http-equiv="refresh" content="0;url=x">', '<form action="x"><input>', '"><a style="position:fixed" href="x">']) {
			it(`a person named ${hostile} is read as that text`, function() {
				const host = show_default(`<p>${PERSON} hello</p>`, {full_name: hostile})
				const node = host.querySelector('.person')
				assert.equal(node.textContent, `${hostile}: `)
				assert.equal(node.children.length, 0, 'no element came out of the name')
			})
			it(`a note titled ${hostile} is read as that text; its body keeps its formatting`, function() {
				const host = show_default(`<p>hello ${NOTE}</p>`, {title: hostile, body: 'see <em>this</em>'})
				const node = host.querySelector('.note')
				assert.equal(node.textContent, ` [${hostile}. see this] `)
				assert.deepEqual([...node.querySelectorAll('*')].map(el => el.localName), ['em'], 'only the body\'s own element')
			})
		}

		// P3-1: the body is markup ONLY when the server says its component is rich text
		// (sanitized on save). A ddo map pointing `body` at a plain-text component, or a
		// note with no class map, renders the stored text AS TEXT.
		const hostile_body = '<img src=x onerror="window.__p31=1">'
		for (const [label, render_class] of [
			['a plain-text body', {title: 'text', body: 'text'}],
			['a note without a render class map', null],
			['an unknown class', {title: 'text', body: 'markup'}]
		]) {
			it(`${label} is read as text, never as markup`, function() {
				const host = show_default(`<p>hello ${NOTE}</p>`, {body: hostile_body, render_class})
				const node = host.querySelector('.note')
				assert.equal(node.querySelector('img'), null, 'no element came out of the body')
				assert.equal(node.textContent, ` [A title. ${hostile_body}] `)
			})
		}

		it('CONTROL: a rich-text body keeps its markup', function() {
			const host = show_default(`<p>hello ${NOTE}</p>`, {body: 'see <em>this</em>'})
			assert.deepEqual([...host.querySelectorAll('.note *')].map(el => el.localName), ['em'])
		})

		it('a name that reads like a mark stays a name', function() {
			const host = show_default(`<p>${PERSON} hello</p>`, {full_name: `Ana ${NOTE}`})
			assert.equal(host.querySelector('.person').textContent, `Ana ${NOTE}: `)
			assert.equal(host.querySelector('.note'), null)
		})

		it('a mark inside an attribute value stays there, and the value never becomes markup', function() {
			const stored = `<p><img src="x.jpg" alt="${PERSON}"> ${PERSON} <a title="<p><b>no</b>">t</a></p>`
			const host = show_default(stored)
			assert.equal(host.querySelector('img').getAttribute('alt'), PERSON, 'the attribute is the stored one')
			assert.equal(host.querySelectorAll('.person').length, 1, 'the mark in the text is rendered')
			assert.equal(host.querySelector('b'), null, 'nothing of the title value came out')
			assert.equal(host.querySelector('a').getAttribute('title'), '<p><b>no</b>')
		})

		// the save sanitizer keeps `<[` (it is text): what the mark renders to must not
		// turn that '<' into a tag
		it('a mark that renders to nothing does not join a "<" to the text after it', function() {
			const unknown_person	= `[person-a-1-x-data:${payload({...person, section_id: 99})}:data]`
			const unknown_note		= `[note-a-1-1-data:${payload({...note, section_id: 99})}:data]`
			const reference			= '[reference-n-1-x-data::data]'
			for (const mark of [unknown_person, unknown_note, reference]) {
				const host = show_default(`<p>a <${mark}img src="x" data-zz="1"> b</p>`)
				assert.equal(host.querySelector('img'), null, mark)
				assert.include(host.textContent, '<img src="x" data-zz="1"> b', 'it reads as the text it was')
			}
		})

		it('a mark inside the inserted note body is not read again', function() {
			for (const mark of ['[lang-a-1-x-data::data]', '[TC_00:00:01.000_TC]', PERSON]) {
				const host = show_default(`<p>hello ${NOTE}</p>`, {body: `<em title="${mark}<img src=x>">x</em>`})
				assert.equal(host.querySelector('img'), null, mark)
				assert.equal(host.querySelector('.note em').getAttribute('title'), `${mark}<img src=x>`)
			}
		})

		it('CONTROL: the lang mark in the text is rendered', function() {
			const host = show_default('<p>[lang-a-1-spa-data::data] hola</p>')
			assert.equal(host.querySelector('.lang')?.textContent, 'spa: ')
			// the label is optional in the grammar
			const bare = show_default("<p>hola [lang-a-1-data:['lg-spa']:data] adiós</p>")
			assert.equal(bare.querySelector('.lang')?.textContent, ': ')
			assert.match(bare.textContent, /hola .*adiós/)
		})

		it('a mark with an unreadable locator does not take the view down', function() {
			const host = show_default('<p>before [person-a-1-Ana-data:{not a locator:data] after</p>')
			assert.include(host.textContent, 'before')
			assert.include(host.textContent, 'after')
		})
	})

})

// @license-end

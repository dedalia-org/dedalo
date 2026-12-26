// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert */
/*eslint no-undef: "error"*/
'use strict';

/**
 * TEST_TOOL_TOOL_TRANSCRIPTION
 * Client-side coverage for the transcription tool.
 *
 * The tool's deeper render/open path needs a host section with a configured
 * media + text_area ddo_map, plus the lazily-imported Whisper Web Worker
 * (browser_whisper.js) and WebGPU/WASM runtime, none of which are guaranteed in
 * the headless harness. This suite therefore asserts the reliable, fixture-free
 * contract that every tool shares:
 *   - the module exports a constructor named exactly as its model,
 *   - construction seeds the documented instance properties,
 *   - the prototype is wired with the common + tool-specific lifecycle methods.
 *
 * This is the locked client template (layer 1: module-load + construct + wiring).
 *
 * Plus the "Assign speakers" person-tag scan (collect_person_tags): it runs
 * tr's LINEAR `person_tag` mark, not the inline lazy regex that was O(n²) on a
 * line of unterminated openers and froze the tab. Pinned two ways: a hostile
 * line stays under a time bound the old regex misses (~860 ms on 190 KB), and
 * on benign seeded texts the scan equals the old regex VERBATIM (the oracle).
 */

import {ApiError, client_refusal, client_skipped} from '../../../core/common/js/api_error.js'
import {data_manager} from '../../../core/common/js/data_manager.js'
import {event_manager} from '../../../core/common/js/event_manager.js'
import {dispose_instance_scopes, renew_render_scope} from '../../../core/common/js/lifecycle.js'
import {ui} from '../../../core/common/js/ui.js'
import {apply_declined_run, begin_transcription_run, confirm_replace_transcription, render_automatic_transcription, run_browser_transcription, saved_by_server_job, set_lang_locked } from '../../../tools/tool_transcription/js/render_tool_transcription.js'
import {create_status_panel} from '../../../tools/tool_transcription/js/render_transcription_status.js'
import * as transcription_module from '../../../tools/tool_transcription/js/tool_transcription.js'

const {tool_transcription} = transcription_module

// the retired inline scan, verbatim (assign_speakers before the linear mark) save
// the payload `.`, read as PHP PCRE's `[^\n]` (owner 2026-12-13: only `\n` ends)
const OLD_TAG_RE_SOURCE = /\[person-([a-z])-([0-9]{1,6})-([^-]{0,22}?)-data:([^\n]*?):data\]/g

// the retired loop, verbatim, over the oracle regex
const old_collect = function( value ) {
	const TAG_RE	= new RegExp(OLD_TAG_RE_SOURCE.source, OLD_TAG_RE_SOURCE.flags)
	const found		= new Map()
	let match
	while ((match = TAG_RE.exec( value ))!==null) {
		const tag = match[0]
		let entry = found.get( tag )
		if (!entry) {
			entry = { tag: tag, label: match[3], data: match[4], count: 0, indexes: [] }
			found.set( tag, entry )
		}
		entry.count++
		if (entry.indexes.length<2) {
			entry.indexes.push( match.index )
		}
	}
	return found
}

// seeded benign texts (mulberry32): real tags, placeholders, near-misses
const mulberry32 = (seed) => {
	let state = seed >>> 0
	return () => {
		state = (state + 0x6d2b79f5) >>> 0
		let t = state
		t = Math.imul(t ^ (t >>> 15), t | 1)
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296
	}
}
const PIECES = [
	"[person-a-1-P1-data::data]",
	"[person-a-2-P2-data::data]",
	"[person-a-1-Ana-data:{'section_tipo':'test3','section_id':'1'}:data]",
	"[person-b-12-Joan Ros-data:{'section_tipo':'test3','section_id':'2'}:data]",
	"[person-a-123456-" + 'L'.repeat(22) + "-data:x:data]",
	"[person-a-1-" + 'L'.repeat(23) + "-data:x:data]",
	"[person-a-1234567-X-data::data]",
	"[person-a--X-data::data]",
	"[person-A-1-X-data::data]",
	"[person-a-1-a-b-data::data]",
	"[person-a-1--data::data]",
	"[person-a-1-X-data:a]b:data]",
	"[person-a-1-X-data:",
	":data]",
	"[TC_00:01:02.500_TC]",
	"<p>",
	"</p>",
	" texto ",
	"-",
	"[",
	"]",
	"\n",
	"\r",
	"\u2028",
	"[person-a-3-R-data:a\rb\u2029c:data]",
]
const seeded_texts = (seed, count) => {
	const random = mulberry32(seed)
	const texts = []
	for (let i = 0; i < count; i++) {
		let text = ''
		const pieces = 1 + Math.floor(random() * 14)
		for (let j = 0; j < pieces; j++) {
			text += PIECES[Math.floor(random() * PIECES.length)]
		}
		texts.push(text)
	}
	return texts
}
const as_rows = (found) => [...found.values()].map( e => [e.tag, e.label, e.data, e.count, ...e.indexes] )



describe('TOOL_TRANSCRIPTION CLIENT TEST', function() {

	this.timeout(10000)

	it('module exports the tool constructor', function() {
		assert.equal(typeof tool_transcription, 'function', 'expected tool_transcription to be a constructor function')
	})

	it('construct seeds the documented instance properties', function() {
		const instance = new tool_transcription()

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
		assert.equal(instance.media_component, null, 'expected media_component null')
		assert.equal(instance.transcription_component, null, 'expected transcription_component null')
		assert.equal(instance.relation_list, null, 'expected relation_list null')
	})

	it('prototype is wired with the lifecycle methods', function() {
		// common lifecycle delegated from tool_common / common
		assert.equal(typeof tool_transcription.prototype.render, 'function', 'expected render wired')
		assert.equal(typeof tool_transcription.prototype.destroy, 'function', 'expected destroy wired')
		assert.equal(typeof tool_transcription.prototype.refresh, 'function', 'expected refresh wired')
		// render mode delegated to render_tool_transcription
		assert.equal(typeof tool_transcription.prototype.edit, 'function', 'expected edit wired')
		// tool-specific overrides defined on the module
		assert.equal(typeof tool_transcription.prototype.init, 'function', 'expected init defined')
		assert.equal(typeof tool_transcription.prototype.build, 'function', 'expected build defined')
		assert.equal(typeof tool_transcription.prototype.load_relation_list, 'function', 'expected load_relation_list defined')
		assert.equal(typeof tool_transcription.prototype.get_user_tools, 'function', 'expected get_user_tools defined')
		assert.equal(typeof tool_transcription.prototype.build_subtitles_file, 'function', 'expected build_subtitles_file defined')
		assert.equal(typeof tool_transcription.prototype.automatic_transcription, 'function', 'expected automatic_transcription defined')
		assert.equal(typeof tool_transcription.prototype.automatic_transcription_server, 'function', 'expected automatic_transcription_server defined')
		assert.equal(typeof tool_transcription.prototype.check_server_transcriber_status, 'function', 'expected check_server_transcriber_status defined')
	})

	it('collect_person_tags equals the retired regex on benign seeded texts', function() {
		const collect = transcription_module.collect_person_tags
		assert.equal(typeof collect, 'function', 'expected collect_person_tags exported')
		let matched = 0
		for (const text of seeded_texts(20261128, 3000)) {
			const expected = as_rows(old_collect(text))
			assert.deepEqual(as_rows(collect(text)), expected, `scan differs on ${JSON.stringify(text)}`)
			matched += expected.length
		}
		// a dead scan (nothing ever matched) must not pass as "equal"
		assert.isAbove(matched, 1000, 'expected the seeded texts to carry real tags')
	})

	it('"Assign speakers" scan is linear on a line of unterminated person openers', async function() {
		const BOUND_MS	= 300
		const hostile	= '[person-a-1-x-data:'.repeat(10000) // 190 KB, no closer
		const self		= { transcription_component: { data: { tags_persons: [], entries: [] } } }
		const start		= performance.now()
		const result	= await tool_transcription.prototype.assign_speakers.call(self, { value: hostile })
		const elapsed	= performance.now() - start
		assert.strictEqual(result, false, 'no tag closes: nothing to offer')
		assert.isBelow(elapsed, BOUND_MS, `assign_speakers took ${Math.round(elapsed)} ms on ${hostile.length} chars`)
	})

	describe('RCX-038: speaker bindings apply in ONE pass', function() {

		const ANA	= "[person-a-1-Ana-data:{'section_tipo':'test3','section_id':'1'}:data]"
		const JUAN	= "[person-a-2-Juan-data:{'section_tipo':'test3','section_id':'2'}:data]"
		const P1	= '[person-a-1-P1-data::data]'
		const {apply_speaker_bindings} = transcription_module

		it('a swap keeps two people (the chained split/join gave both turns to one)', function() {
			const text = `<p>${ANA} hola</p><p>${JUAN} adiós</p>`
			const out = apply_speaker_bindings(text, [{from: ANA, to: JUAN}, {from: JUAN, to: ANA}])
			assert.equal(out, `<p>${JUAN} hola</p><p>${ANA} adiós</p>`)
		})

		it('a placeholder bound onto a tag another row moves is not moved again', function() {
			const text = `${P1} uno ${ANA} dos`
			const out = apply_speaker_bindings(text, [{from: P1, to: ANA}, {from: ANA, to: JUAN}])
			assert.equal(out, `${ANA} uno ${JUAN} dos`)
		})

		it('replaces every occurrence, leaves other text, and treats $ literally', function() {
			const to = "[person-a-3-$&$1-data::data]"
			const out = apply_speaker_bindings(`${P1} a ${P1} b ${ANA}`, [{from: P1, to}])
			assert.equal(out, `${to} a ${to} b ${ANA}`)
		})

		it('no bindings returns the text unchanged', function() {
			assert.equal(apply_speaker_bindings('x', []), 'x')
		})
	})

	describe('RCX-037: a run saves into the language it transcribed, and asks first', function() {

		const make = (lang, entries) => {
			const instance = new tool_transcription()
			const calls = []
			instance.transcription_component = {
				lang	: lang,
				data	: { entries },
				change_value : (options) => { calls.push(options); return Promise.resolve(true) }
			}
			return { instance, calls }
		}

		it('save_transcription refuses when the shown language is not the run language', async function() {
			const { instance, calls } = make('lg-eng', [])
			let error = null
			try { await instance.save_transcription('<p>x</p>', 'lg-spa') } catch (e) { error = e }
			assert.ok(error instanceof Error, 'rejects with the reason')
			assert.equal(calls.length, 0, 'nothing written')
		})

		it('save_transcription writes item 1 of the run language when it is shown', async function() {
			const { instance, calls } = make('lg-spa', [])
			await instance.save_transcription('<p>x</p>', 'lg-spa')
			assert.equal(calls.length, 1)
			assert.equal(calls[0].changed_data[0].value.lang, 'lg-spa')
			assert.equal(calls[0].changed_data[0].id, 1)
		})

		// RCZ-244: change_value RESOLVES with a refusal
		it('save_transcription rejects when the server refuses, or nothing was attempted', async function() {
			// Q8.1: nothing attempted is a skip or a client.refused envelope, never `false`
			for (const answer of [{ok: false, error: new ApiError({code: 'perm.denied', source: 'server', message: 'no write'})}, client_skipped('unchanged'), client_refusal('busy', 'already saving')]) {
				const { instance } = make('lg-spa', [])
				instance.transcription_component.change_value = async () => answer
				let error = null
				try { await instance.save_transcription('<p>x</p>', 'lg-spa') } catch (e) { error = e }
				assert.ok(error instanceof Error, 'never counted as written')
				assert.isAbove(error.message.length, 0, 'with a reason')
			}
		})

		it('has_transcription_text: tags/markup/whitespace alone are not text', function() {
			assert.equal(make('lg-spa', []).instance.has_transcription_text(), false)
			assert.equal(make('lg-spa', [{id:1, lang:'lg-spa', value:'<p>[TC_00:00:01.000_TC] &nbsp; </p>'}]).instance.has_transcription_text(), false)
			assert.equal(make('lg-spa', [{id:1, lang:'lg-spa', value:'<p>[TC_00:00:01.000_TC] hola</p>'}]).instance.has_transcription_text(), true)
		})

		it('set_lang_locked disables and re-enables the selector', function() {
			const instance = new tool_transcription()
			instance.lang_selector_node = document.createElement('select')
			set_lang_locked(instance, true)
			assert.equal(instance.lang_selector_node.disabled, true)
			set_lang_locked(instance, false)
			assert.equal(instance.lang_selector_node.disabled, false)
			set_lang_locked(new tool_transcription(), true) // no selector: no throw
		})

		it('save_transcription refuses a call that does not state the language', async function() {
			const { instance, calls } = make('lg-spa', [])
			let error = null
			try { await instance.save_transcription('<p>x</p>') } catch (e) { error = e }
			assert.ok(error instanceof Error, 'rejects')
			assert.equal(calls.length, 0, 'nothing written')
		})

		// the RUN (the button's browser case): lock for the run, release on
		// settle (rejection included), save into the language transcribed
		const run_instance = (lang, run) => {
			const { instance, calls } = make(lang, [])
			instance.lang_selector_node = document.createElement('select')
			instance.automatic_transcription = run
			return { instance, calls }
		}

		it('run: the selector is locked while the run works and released after; the save names the run language', async function() {
			let locked_during = null
			const { instance, calls } = run_instance('lg-spa', async () => {
				locked_during = instance.lang_selector_node.disabled
				return ['<p>hola</p>']
			})
			const seen = []
			const { saved } = await run_browser_transcription(instance, {}, 'lg-spa', (response) => seen.push(response))
			await saved
			assert.equal(locked_during, true, 'locked during the run')
			assert.equal(instance.lang_selector_node.disabled, false, 'released after')
			assert.equal(seen.length, 1, 'before_save ran')
			assert.equal(calls.length, 1)
			assert.equal(calls[0].changed_data[0].value.lang, 'lg-spa')
			assert.equal(calls[0].changed_data[0].value.value, '<p>hola</p>')
		})

		it('run: a language switch during the run writes nothing (the save rejects)', async function() {
			const { instance, calls } = run_instance('lg-spa', async () => {
				instance.transcription_component.lang = 'lg-eng' // the other language is shown now
				return ['<p>hola</p>']
			})
			const { saved } = await run_browser_transcription(instance, {}, 'lg-spa')
			let error = null
			try { await saved } catch (e) { error = e }
			assert.ok(error instanceof Error, 'the save rejected with the reason')
			assert.equal(calls.length, 0, 'the other language was not overwritten')
		})

		it('run: a rejected run releases the selector and saves nothing', async function() {
			const { instance, calls } = run_instance('lg-spa', async () => { throw new Error('engine died') })
			let error = null
			try { await run_browser_transcription(instance, {}, 'lg-spa') } catch (e) { error = e }
			assert.ok(error instanceof Error)
			assert.equal(instance.lang_selector_node.disabled, false, 'released on rejection')
			assert.equal(calls.length, 0)
		})

		it('run: a run that produced nothing saves nothing', async function() {
			const { instance, calls } = run_instance('lg-spa', async () => false)
			const { saved } = await run_browser_transcription(instance, {}, 'lg-spa')
			assert.equal(saved, null)
			assert.equal(calls.length, 0)
		})

		it('confirm: asked only when the shown language has text, and its answer decides', async function() {
			const original_confirm = ui.confirm
			const asked = []
			let answer = false
			ui.confirm = (options) => { asked.push(options); return Promise.resolve(answer) }
			try {
				const empty = make('lg-spa', []).instance
				empty.get_tool_label = () => null
				assert.equal(await confirm_replace_transcription(empty), true, 'no text: go ahead')
				assert.equal(asked.length, 0, 'no text: not asked')

				const full = make('lg-spa', [{id:1, lang:'lg-spa', value:'<p>hola</p>'}]).instance
				full.get_tool_label = () => null
				assert.equal(await confirm_replace_transcription(full), false, 'cancelled: nothing starts')
				assert.equal(asked.length, 1, 'text: asked')
				answer = true
				assert.equal(await confirm_replace_transcription(full), true, 'accepted: the run starts')
			} finally {
				ui.confirm = original_confirm
			}
		})

		// THE RUN SITE (review #1): the REAL panel, the REAL button. Only the
		// engine, the save and the server probes are stubbed.
		const render_panel = (instance, type='browser') => {
			instance.context = {config: {transcriber_engine: {value: [{name: 'whisper', type}]}, transcriber_quality: false}}
			instance.get_tool_label = () => null
			instance.media_component = {section_tipo: 'test3', section_id: 1, id: 'w12_media', model: 'component_av'}
			instance.get_model_sources = async () => ({ok: true, data: {}})
			instance.get_background_job_status = async () => ({ok: true, data: null})
			const node = render_automatic_transcription({self: instance})
			document.body.appendChild(node)
			return node
		}
		const until = async (predicate, ms=4000) => {
			const end = Date.now() + ms
			while (!predicate() && Date.now() < end) await new Promise(r => setTimeout(r, 20))
		}

		it('click: the real button locks the selector for the run and saves into the run language', async function() {
			const original_confirm = ui.confirm
			ui.confirm = () => Promise.resolve(true)
			const { instance } = make('lg-spa', [{id:1, lang:'lg-spa', value:'<p>viejo</p>'}])
			instance.lang_selector_node = document.createElement('select')
			let locked_during = null
			let runs = 0
			instance.automatic_transcription = async () => {
				runs++
				locked_during = instance.lang_selector_node.disabled
				// the shown language moves while the engine works (a refresh, a
				// second door): the save must still name the TRANSCRIBED one
				instance.transcription_component.lang = 'lg-eng'
				return ['<p>hola</p>']
			}
			const saves = []
			instance.save_transcription = (html, lang) => { saves.push({html, lang}); return Promise.resolve(true) }
			const node = render_panel(instance)
			try {
				node.querySelector('.button_automatic_transcription').click()
				await until(() => saves.length > 0)
				assert.equal(runs, 1, 'the run started')
				assert.equal(locked_during, true, 'the selector was locked while the engine worked')
				assert.equal(instance.lang_selector_node.disabled, false, 'released after')
				assert.deepEqual(saves.map(s => s.lang), ['lg-spa'], 'the save names the run language')
			} finally {
				ui.confirm = original_confirm
				node.remove()
			}
		})

		it('settings: the model picker lists the models of the chosen engine, and only those (RDA-1423)', async function() {
			const { instance } = make('lg-spa', [])
			render_panel(instance).remove() // the instance's stand-ins
			instance.context = {config: {
				transcriber_engine	: {value: [{name: 'zz_here', type: 'browser', label: 'here'}, {name: 'zz_box', type: 'server', label: 'box'}]},
				transcriber_quality	: {default: 'zz_b', value: [
					{name: 'zz/a', label: 'zz_a', tier: 'browser'},
					{name: 'zz/b', label: 'zz_b'},
					{name: 'zz_box_model', label: 'zz_box_model', tier: 'server'}
				]}
			}}
			const panel		= render_automatic_transcription({self: instance})
			const engine	= panel.querySelector('.engine_label select')
			const model		= panel.querySelector('.quality_label select')
			const choose	= (name) => {
				engine.value = name
				engine.dispatchEvent(new Event('change'))
				return [...model.options].map(option => option.value)
			}
			assert.deepEqual(choose('zz_here'), ['zz/a', 'zz/b'], 'a browser engine: the browser models, one without tier included')
			assert.equal(model.value, 'zz/b', 'the configured default')
			assert.deepEqual(choose('zz_box'), ['zz_box_model'], 'a server engine: its own')
			assert.equal(model.value, 'zz_box_model', 'and one of them is chosen')
		})

		// RCZ-230, from the press to the report: the submit's job id is what is asked about
		it('click: a server run whose save job failed reports "not saved", and asked about ITS job', async function() {
			const { instance } = make('lg-spa', [])
			instance.lang_selector_node = document.createElement('select')
			instance.transcription_component.refresh = async () => true
			instance.automatic_transcription_server = async () => ({ok: true, data: {pid: 'zz_pid'}, background_job_id: 'zz_job'})
			instance.check_server_transcriber_status = async () => ({ok: true, data: {status: 3}})
			const node = render_panel(instance, 'server')
			const asked = []
			instance.get_background_job_status = async (id) => { asked.push(id); return {ok: true, data: {status: 'error', error: 'zz refused'}} }
			try {
				const button = node.querySelector('.button_automatic_transcription')
				button.click()
				await until(() => /not saved/.test(node.textContent))
				assert.include(node.textContent, 'not saved')
				assert.include(node.textContent, 'zz refused')
				assert.include(asked, 'zz_job')
				assert.isFalse(button.classList.contains('disable'), 'the button is back')
			} finally {
				node.remove()
			}
		})

		// the server was restarted: the job is gone, what the run's language holds is the answer
		it('click: a server run whose job is gone is judged by the language it ran in, or said unknown', async function() {
			for (const [shown, severity] of [['lg-spa', 'success'], ['lg-eng', 'warning']]) {
				const { instance } = make('lg-spa', [])
				instance.lang_selector_node = document.createElement('select')
				const component = instance.transcription_component
				component.refresh = async () => {
					component.lang = shown
					component.data = {entries : [{id: 1, lang: shown, value: '<p>texto</p>'}]}
					return true
				}
				instance.automatic_transcription_server = async () => ({ok: true, data: {pid: 'zz_pid'}, background_job_id: 'zz_job'})
				instance.check_server_transcriber_status = async () => ({ok: true, data: {status: 3}})
				const node = render_panel(instance, 'server')
				// the run's own report; the panel's readiness lines carry severities too
				const report = () => node.querySelector('.status_report')
				instance.get_background_job_status = async () => ({ok: false, error: new ApiError({code: 'tool.job_not_found', source: 'server', message: 'zz job gone'})})
				try {
					const button = node.querySelector('.button_automatic_transcription')
					button.click()
					await until(() => report())
					assert.ok(report()?.classList.contains('severity_' + severity), `${shown}: ${node.textContent}`)
					if (severity==='warning') {
						assert.include(report().textContent, 'zz job gone', 'the reason the server gave')
					}
					assert.notInclude(node.textContent, 'not saved')
					assert.isFalse(button.classList.contains('disable'))
				} finally {
					node.remove()
				}
			}
		})

		it('click: a declined replace question means the engine is never called', async function() {
			const original_confirm = ui.confirm
			let asked = 0
			ui.confirm = () => { asked++; return Promise.resolve(false) }
			const { instance } = make('lg-spa', [{id:1, lang:'lg-spa', value:'<p>viejo</p>'}])
			instance.lang_selector_node = document.createElement('select')
			let runs = 0
			instance.automatic_transcription = async () => { runs++; return ['<p>x</p>'] }
			instance.save_transcription = () => Promise.resolve(true)
			const node = render_panel(instance)
			try {
				node.querySelector('.button_automatic_transcription').click()
				await until(() => asked > 0)
				await new Promise(r => setTimeout(r, 200))
				assert.equal(asked, 1, 'asked')
				assert.equal(runs, 0, 'declined: automatic_transcription never called')
				assert.equal(instance.lang_selector_node.disabled, false, 'nothing locked')
			} finally {
				ui.confirm = original_confirm
				node.remove()
			}
		})

		// ASSIGN SPEAKERS (review #6): the save names the language READ when the
		// dialog opened; a failed save is reported once
		const P1_TAG	= '[person-a-1-P1-data::data]'
		const ANA_TAG	= "[person-a-2-Ana-data:{'section_tipo':'test3','section_id':'1'}:data]"
		const open_and_apply = async (instance, switch_to=null) => {
			instance.get_tool_label = () => null
			instance.transcription_component.tags_to_html = () => ''
			const pending = instance.assign_speakers({
				value	: `<p>${P1_TAG} hola</p>`,
				persons	: [{full_name: 'Ana', tag: ANA_TAG, data: {section_tipo: 'test3', section_id: 1}}],
				lang	: 'lg-spa'
			})
			if (switch_to) instance.transcription_component.lang = switch_to // the user switched the selector
			const dialog = [...document.querySelectorAll('.transcription_speakers_map')].pop()
			assert.ok(dialog, 'the speaker dialog opened')
			dialog.querySelector('select').value = '0'
			const modal = dialog.closest('dd-modal')
			;[...(modal || document).querySelectorAll('.button_apply_speakers')].pop().click()
			return pending
		}
		const notifications = () => {
			const seen = []
			const token = event_manager.subscribe('notification', (data) => seen.push(data))
			return { seen, stop: () => event_manager.unsubscribe(token) }
		}

		it('assign_speakers: the binding is saved into the language it was opened on', async function() {
			const { instance, calls } = make('lg-spa', [])
			const changed = await open_and_apply(instance)
			assert.equal(changed, true)
			await until(() => calls.length > 0, 1000)
			assert.equal(calls.length, 1)
			assert.equal(calls[0].changed_data[0].value.lang, 'lg-spa')
			assert.include(calls[0].changed_data[0].value.value, ANA_TAG)
		})

		it('assign_speakers: switched to another language before applying → nothing written there, ONE error notification', async function() {
			const { instance, calls } = make('lg-spa', [])
			const watch = notifications()
			try {
				await open_and_apply(instance, 'lg-eng')
				await until(() => watch.seen.length > 0, 1000)
				assert.equal(calls.length, 0, 'the lg-eng transcription was not overwritten')
				assert.equal(watch.seen.length, 1, 'the failed save is reported once')
				assert.equal(watch.seen[0].type, 'error')
			} finally {
				watch.stop()
			}
		})

		it('begin: over text a browser engine asks, a server engine is refused (it only fills an empty language, RCZ-230)', async function() {
			const original_confirm = ui.confirm
			const asked = []
			let answer = false
			ui.confirm = (options) => { asked.push(options); return Promise.resolve(answer) }
			const engines = [{name:'whisper', type:'browser'}, {name:'remote', type:'server'}]
			try {
				const full = make('lg-spa', [{id:1, lang:'lg-spa', value:'<p>hola</p>'}]).instance
				full.get_tool_label = () => null
				const reports = []
				full.status_panel = { report: (r) => reports.push(r) }
				assert.isNull(await begin_transcription_run(full, {active:true, engines, engine_name:'whisper'}), 'cancelled, no run')
				answer = true
				assert.equal((await begin_transcription_run(full, {active:true, engines, engine_name:'whisper'}))?.name, 'whisper', 'accepted, runs')
				assert.equal(asked.length, 2, 'asked on every click over text')
				assert.equal(reports.length, 0)

				assert.isNull(await begin_transcription_run(full, {active:true, engines, engine_name:'remote'}), 'server engine over text: no run')
				assert.equal(asked.length, 2, 'not asked: it cannot replace')
				assert.equal(reports.length, 1, 'told why')
				// the server's rule is ANY content, a timecode alone included
				const tags = make('lg-spa', [{id:1, lang:'lg-spa', value:'<p>[TC_00:00:01.000_TC]</p>'}]).instance
				tags.get_tool_label = () => null
				assert.isNull(await begin_transcription_run(tags, {active:true, engines, engine_name:'remote'}))

				asked.length = 0
				assert.isNull(await begin_transcription_run(full, {active:false, engines, engine_name:'whisper'}), 'inactive: nothing')
				assert.isNull(await begin_transcription_run(full, {active:true, engines, engine_name:'nope'}), 'unknown engine: nothing')
				assert.equal(asked.length, 0, 'nor is anything asked')

				const empty = make('lg-spa', []).instance
				empty.get_tool_label = () => null
				for (const engine_name of ['whisper', 'remote']) {
					assert.equal((await begin_transcription_run(empty, {active:true, engines, engine_name}))?.name, engine_name, 'no text: runs unasked')
				}
				assert.equal(asked.length, 0)
			} finally {
				ui.confirm = original_confirm
			}
		})

		// RCY-112: the editor is NOT locked during a run — text the archivist
		// changed meanwhile (same language) is never replaced unasked
		it('run: an edit made DURING the run re-asks before the save; declined → nothing written, kept_edits (RCY-112)', async function() {
			const original_confirm = ui.confirm
			const asked = []
			let answer = false
			ui.confirm = (options) => { asked.push(options); return Promise.resolve(answer) }
			try {
				for (const accept of [false, true]) {
					answer = accept
					asked.length = 0
					const { instance, calls } = run_instance('lg-spa', async () => {
						// the archivist saved a correction while the engine worked
						instance.transcription_component.data.entries = [{id:1, lang:'lg-spa', value:'<p>corregido a mano</p>'}]
						return ['<p>hola</p>']
					})
					instance.get_tool_label = () => null
					const { saved } = await run_browser_transcription(instance, {}, 'lg-spa')
					let error = null
					try { await saved } catch (e) { error = e }
					assert.equal(asked.length, 1, `accept=${accept}: asked again at the save`)
					if (accept) {
						assert.isNull(error)
						assert.equal(calls.length, 1, 'accepted: the result replaces the edit')
						assert.equal(calls[0].changed_data[0].value.value, '<p>hola</p>')
					} else {
						assert.ok(error && error.kept_edits===true, 'declined: the save rejects as kept_edits')
						assert.equal(calls.length, 0, 'declined: the edit stays')
					}
				}
				// an edit still PENDING in the editor (not saved yet) counts too
				asked.length = 0
				answer = false
				const pending = run_instance('lg-spa', async () => {
					pending.instance.transcription_component.data.changed_data = [{action:'update', key:0, value:{}}]
					return ['<p>hola</p>']
				})
				pending.instance.get_tool_label = () => null
				const { saved } = await run_browser_transcription(pending.instance, {}, 'lg-spa')
				try { await saved } catch (e) { /* kept */ }
				assert.equal(asked.length, 1, 'a pending edit re-asks')
				assert.equal(pending.calls.length, 0)

				// control: nothing changed during the run → saved unasked
				asked.length = 0
				const quiet = run_instance('lg-spa', async () => ['<p>hola</p>'])
				await (await run_browser_transcription(quiet.instance, {}, 'lg-spa')).saved
				assert.equal(asked.length, 0, 'no edit: not asked')
				assert.equal(quiet.calls.length, 1)
			} finally {
				ui.confirm = original_confirm
			}
		})

		// RCY-112 review: declining the replace over the archivist's edits keeps
		// the RUN'S OUTPUT (minutes of work) — offered, asked again, written only
		// when accepted; a new run retires it
		it('run: a declined result is KEPT and offered; applying asks again and writes it; a new run retires it (RCY-112)', async function() {
			const original_confirm = ui.confirm
			const asked = []
			let answer = false
			ui.confirm = (options) => { asked.push(options); return Promise.resolve(answer) }
			try {
				const { instance, calls } = run_instance('lg-spa', async () => {
					instance.transcription_component.data.entries = [{id:1, lang:'lg-spa', value:'<p>corregido a mano</p>'}]
					return ['<p>hola resultado</p>']
				})
				instance.get_tool_label = () => null
				const { saved } = await run_browser_transcription(instance, {}, 'lg-spa')
				let error = null
				try { await saved } catch (e) { error = e }
				assert.ok(error && error.kept_edits===true, 'declined')
				assert.deepEqual(error.run_result, { html: '<p>hola resultado</p>', lang: 'lg-spa' }, 'the run\'s output rides the rejection')
				assert.equal(calls.length, 0, 'nothing written by the decline')

				// the caller keeps it (render_automatic_transcription) — then the remedy
				instance.declined_run = error.run_result
				const reports = []
				instance.status_panel = { report: (r) => reports.push(r) }
				asked.length = 0
				answer = false
				// the second decline is said as what it is, in the user's language:
				// never 'Transcription error', never an English-only sentence
				const labels_asked = []
				instance.get_tool_label = (name, ...args) => { labels_asked.push(name); return `[${name}${args.length ? ':' + args.join(',') : ''}]` }
				assert.isFalse(await apply_declined_run(instance), 'declined again: nothing written')
				assert.strictEqual(reports.at(-1)?.message, '[run_result_kept]', 'a deliberate decline is not an error')
				assert.match(reports.at(-1)?.detail, /^\[run_result_kept_detail:/, 'the detail is a tool label (translated), with the language')
				assert.notInclude(labels_asked, 'transcription_error')
				instance.get_tool_label = () => null
				assert.equal(asked.length, 1, 'asked again before writing')
				assert.equal(calls.length, 0)
				assert.deepEqual(instance.declined_run, error.run_result, 'still kept')
				assert.equal(reports.at(-1)?.action_key, 'action_apply_run_result',
					'still kept: OFFERED again (the pressed button disabled itself)')

				// a write the server refused keeps it AND offers it again (RCZ-244)
				const original_change = instance.transcription_component.change_value
				instance.transcription_component.change_value = async () => ({ok: false, error: new ApiError({code: 'perm.denied', source: 'server', message: 'no write'})})
				answer = true
				reports.length = 0
				assert.isFalse(await apply_declined_run(instance), 'refused write: false')
				assert.deepEqual(instance.declined_run, error.run_result, 'refused write: still kept')
				assert.equal(reports.at(-1)?.action_key, 'action_apply_run_result', 'refused write: offered again')
				instance.transcription_component.change_value = original_change

				assert.isTrue(await apply_declined_run(instance), 'accepted: written')
				assert.equal(calls.length, 1)
				assert.equal(calls[0].changed_data[0].value.value, '<p>hola resultado</p>')
				assert.equal(calls[0].changed_data[0].value.lang, 'lg-spa')
				assert.isNull(instance.declined_run, 'written: no longer kept')
				assert.isFalse(await apply_declined_run(instance), 'nothing kept: nothing to apply')

				// a NEW run retires an earlier declined result (its offer stays on
				// screen; it must never write an older run over the new one)
				instance.declined_run = { html: '<p>viejo</p>', lang: 'lg-spa' }
				instance.automatic_transcription = async () => ['<p>nuevo</p>']
				instance.transcription_component.data.entries = []
				await (await run_browser_transcription(instance, {}, 'lg-spa')).saved
				assert.isNull(instance.declined_run, 'retired by the new run')

				// …and by a SERVER run once its text IS saved, never before (RCZ-230)
				const kept = { html: '<p>viejo</p>', lang: 'lg-spa' }
				const read = []
				instance.transcription_component.refresh = async () => { read.push(1) }
				const verdict = async (answer, entries=[], lang='lg-spa') => {
					instance.declined_run = kept
					instance.transcription_component.data.entries = entries
					instance.get_background_job_status = async () => answer
					return saved_by_server_job(instance, {background_job_id: 'zz_job', lang})
				}
				assert.deepEqual(await verdict({ok: true, data: {status: 'running'}}), {running: true, saved: false, cause: ''})
				assert.equal(read.length, 0)
				assert.strictEqual(instance.declined_run, kept, 'still saving: kept')
				assert.deepEqual(await verdict({ok: true, data: {status: 'error', error: 'already has data'}}), {running: false, saved: false, cause: 'already has data'})
				assert.strictEqual(instance.declined_run, kept, 'the server kept the text: so is the result')
				assert.isTrue((await verdict({ok: true, data: {status: 'done'}})).saved)
				assert.isNull(instance.declined_run, 'saved: retired')
				// the server restarted and no longer knows the job: what the language holds
				const unknown = {ok: false, error: new ApiError({code: 'tool.job_not_found', source: 'server'})}
				assert.isFalse((await verdict(unknown)).saved)
				assert.isTrue((await verdict(unknown, [{id: 1, lang: 'lg-spa', value: '<p>texto</p>'}])).saved)
				assert.equal(read.length, 4, 'the editor is read again after every ending')
				// …of the RUN's language: another one shown says nothing about it
				const other = await verdict(unknown, [{id: 1, lang: 'lg-spa', value: '<p>texto</p>'}], 'lg-eng')
				assert.isNull(other.saved)
				assert.isAbove(other.cause.length, 0, 'the server\'s reason is what is said')
				assert.strictEqual(instance.declined_run, kept, 'unknown: kept')
				// any other failed answer says nothing about the job: asked again, nothing judged
				read.length = 0
				for (const failed of [false, {ok: false, error: new ApiError({code: 'client.timeout', source: 'transport'})}]) {
					const asked_again = await verdict(failed, [{id: 1, lang: 'lg-spa', value: '<p>texto</p>'}])
					assert.deepEqual(asked_again, {running: true, saved: false, cause: ''})
				}
				assert.equal(read.length, 0)
				assert.strictEqual(instance.declined_run, kept)
			} finally {
				ui.confirm = original_confirm
			}
		})

		it('status panel: the kept result is OFFERED as a pressable remedy (RCY-112)', function() {
			const pressed = []
			const panel = create_status_panel({
				self		: { get_tool_label: () => null },
				on_action	: (key) => pressed.push(key)
			})
			panel.report({
				phase		: 'done',
				severity	: 'warning',
				message		: 'Transcription error',
				action		: "Replace with the run's result",
				action_key	: 'action_apply_run_result'
			})
			const button = panel.node.querySelector('button.status_action')
			assert.ok(button, 'a button, not a sentence')
			button.click()
			assert.deepEqual(pressed, ['action_apply_run_result'])
		})

		// RCY-306: one reader of the shown transcription; a language switch that
		// is still loading holds the OLD language's entries under the NEW lang
		it('shown_transcription: the item, its OWN lang, and settled only when it is the shown language (RCY-306)', function() {
			const { instance } = make('lg-eng', [{id:2, lang:'lg-eng', value:'b'}, {id:1, lang:'lg-eng', value:'a'}])
			const shown = instance.shown_transcription()
			assert.equal(shown.value, 'a', 'item 1, wherever it sits')
			assert.equal(shown.key, 1)
			assert.equal(shown.lang, 'lg-eng')
			assert.equal(shown.settled, true)

			const switching = make('lg-eng', [{id:1, lang:'lg-spa', value:'<p>hola</p>'}]).instance
			assert.equal(switching.shown_transcription().lang, 'lg-spa', 'the text is the item language')
			assert.equal(switching.shown_transcription().settled, false)
			assert.equal(switching.has_transcription_text(), true, 'unsettled counts as text: the run asks')

			const building = make('lg-spa', [{id:1, lang:'lg-spa', value:'x'}]).instance
			building.transcription_component.status = 'building'
			assert.equal(building.shown_transcription().settled, false, 'a component loading data is not settled')
		})

		it('assign_speakers: a language switch still loading is refused — nothing opened, nothing written (RCY-306)', async function() {
			const { instance, calls } = make('lg-eng', [{id:1, lang:'lg-spa', value:`<p>${P1_TAG} hola</p>`}])
			instance.get_tool_label = () => null
			instance.transcription_component.data.tags_persons = [{full_name: 'Ana', tag: ANA_TAG, data: {section_tipo: 'test3', section_id: 1}}]
			const before = document.querySelectorAll('.transcription_speakers_map').length
			let error = null
			try { await instance.assign_speakers({}) } catch (e) { error = e }
			assert.ok(error instanceof Error, 'refused with the reason')
			assert.equal(document.querySelectorAll('.transcription_speakers_map').length, before, 'no dialog opened')
			assert.equal(calls.length, 0)
		})

		it('assign_speakers: read from the stored item, the binding is saved into the ITEM language (RCY-306)', async function() {
			const { instance, calls } = make('lg-spa', [{id:1, lang:'lg-spa', value:`<p>${P1_TAG} hola</p>`}])
			instance.get_tool_label = () => null
			instance.transcription_component.tags_to_html = () => ''
			instance.transcription_component.data.tags_persons = [{full_name: 'Ana', tag: ANA_TAG, data: {section_tipo: 'test3', section_id: 1}}]
			const pending = instance.assign_speakers({})
			const dialog = [...document.querySelectorAll('.transcription_speakers_map')].pop()
			assert.ok(dialog, 'the speaker dialog opened')
			dialog.querySelector('select').value = '0'
			;[...(dialog.closest('dd-modal') || document).querySelectorAll('.button_apply_speakers')].pop().click()
			assert.equal(await pending, true)
			await until(() => calls.length > 0, 1000)
			assert.equal(calls[0].changed_data[0].value.lang, 'lg-spa')
			assert.include(calls[0].changed_data[0].value.value, ANA_TAG)
		})

		// RCX-038: the Apply HANDLER binds in one simultaneous pass — a swap
		// through the real dialog must not chain two voices into one person
		it('assign_speakers Apply: swapping two speakers through the dialog saves the SWAP (RCX-038)', async function() {
			const JUAN_TAG = "[person-a-3-Juan-data:{'section_tipo':'test3','section_id':'2'}:data]"
			const { instance, calls } = make('lg-spa', [])
			instance.get_tool_label = () => null
			instance.transcription_component.tags_to_html = () => ''
			const persons = [
				{full_name: 'Ana', tag: ANA_TAG, data: {section_tipo: 'test3', section_id: 1}},
				{full_name: 'Juan', tag: JUAN_TAG, data: {section_tipo: 'test3', section_id: 2}}
			]
			const pending = instance.assign_speakers({
				value	: `<p>${ANA_TAG} uno</p><p>${JUAN_TAG} dos</p>`,
				persons	: persons,
				lang	: 'lg-spa'
			})
			const dialog = [...document.querySelectorAll('.transcription_speakers_map')].pop()
			assert.ok(dialog, 'the speaker dialog opened')
			const selects = [...dialog.querySelectorAll('select')]
			assert.equal(selects.length, 2, 'one row per distinct speaker tag')
			assert.equal(selects[0].value, '0', 'Ana preselected')
			assert.equal(selects[1].value, '1', 'Juan preselected')
			selects[0].value = '1' // Ana's turns → Juan
			selects[1].value = '0' // Juan's turns → Ana
			;[...(dialog.closest('dd-modal') || document).querySelectorAll('.button_apply_speakers')].pop().click()
			assert.equal(await pending, true)
			await until(() => calls.length > 0, 1000)
			assert.equal(
				calls[0].changed_data[0].value.value,
				`<p>${JUAN_TAG} uno</p><p>${ANA_TAG} dos</p>`,
				'swapped — a chained replace would leave both turns to one person'
			)
		})

		// RCY-303: the resume store is per LANGUAGE
		it('partial_id: the key carries the language; the default is the shown one (RCY-303)', function() {
			const { partial_id } = transcription_module
			const { instance } = make('lg-spa', [])
			instance.media_component = {section_tipo: 'test3', section_id: 1}
			instance.transcription_component.tipo = 'test17'
			const spa = partial_id(instance, 'lg-spa')
			const eng = partial_id(instance, 'lg-eng')
			assert.notEqual(spa, eng, 'an lg-spa partial is never the lg-eng run\'s slot')
			assert.equal(partial_id(instance), spa, 'default: the language the editor shows')
		})
	})


	// P2-24 — what a run starts belongs to the tool: its destroy (or the next render of the
	// panel, for the model-job watch) ends it. Before: the worker and the unload guard
	// outlived a closed tool, and the 5 s job poll outlived every re-render.
	describe('P2-24: the worker and the model-job watch end with their owner', function() {

		const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
		const saved = {}
		beforeEach(() => {
			saved.Worker	= window.Worker
			saved.request	= data_manager.request
			saved.get_local	= data_manager.get_local_db_data
			saved.set_local	= data_manager.set_local_db_data
			saved.add		= window.addEventListener
			saved.remove	= window.removeEventListener
		})
		afterEach(() => {
			window.Worker					= saved.Worker
			data_manager.request			= saved.request
			data_manager.get_local_db_data	= saved.get_local
			data_manager.set_local_db_data	= saved.set_local
			window.addEventListener			= saved.add
			window.removeEventListener		= saved.remove
		})

		// 0.1 s of 16 kHz mono silence, as the server's transcribable audio copy
		const wav_url = () => {
			const samples	= 1600
			const buffer	= new ArrayBuffer(44 + samples * 2)
			const view		= new DataView(buffer)
			const text		= (offset, value) => { for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i)) }
			text(0, 'RIFF'); view.setUint32(4, 36 + samples * 2, true); text(8, 'WAVE')
			text(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true)
			view.setUint32(24, 16000, true); view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true)
			text(36, 'data'); view.setUint32(40, samples * 2, true)
			return URL.createObjectURL(new Blob([buffer], {type: 'audio/wav'}))
		}

		// a browser-whisper run up to its worker: the audio copy, the sources, the slot are
		// stubbed; the Worker is a fake that answers `reply(message)` (none: the run stays
		// in flight)
		const start_run = (reply = null) => {
			const made		= []
			const requests	= []
			const guards	= new Set() // the live beforeunload handlers
			const audio		= wav_url()
			window.Worker = class {
				constructor() { this.terminated = false; this.posted = []; made.push(this) }
				postMessage(message) {
					this.posted.push(message)
					const answer = reply ? reply(message) : null
					if (answer) setTimeout(() => this.onmessage?.({data: answer}), 0)
				}
				terminate() { this.terminated = true }
			}
			window.addEventListener = function(type, fn, ...rest) {
				if (type==='beforeunload') guards.add(fn)
				return saved.add.call(this, type, fn, ...rest)
			}
			window.removeEventListener = function(type, fn, ...rest) {
				if (type==='beforeunload') guards.delete(fn)
				return saved.remove.call(this, type, fn, ...rest)
			}
			data_manager.request = async (options) => {
				const action = options?.body?.source?.action
				requests.push(action)
				return action==='create_transcribable_audio_file'
					? {ok: true, data: audio}
					: {ok: true, data: true}
			}
			data_manager.get_local_db_data = async () => null
			data_manager.set_local_db_data = async () => true
			const instance = new tool_transcription()
			instance.get_tool_label		= () => null
			instance.media_component	= {tipo: 'test99', section_id: 1, section_tipo: 'test3'}
			instance.transcription_component = {tipo: 'test98', section_id: 1, section_tipo: 'test3', lang: 'lg-spa', data: {entries: []}}
			instance.get_model_sources	= async () => ({ok: true, data: {model_host: '/dedalo/ai_models/', store_ready: true}})
			instance.json_langs			= [{dd_lang: 'lg-spa', tld2: 'es'}]
			const nodes = {status_panel: create_status_panel({self: instance})}
			const run = instance.automatic_transcription({transcriber_quality: 'zz_model', nodes, source_lang: 'lg-spa'})
			return {instance, run, made, requests, guards}
		}
		// waits for the run to reach a state, and FAILS when it never does
		const until = async (predicate, what='the awaited state', ms=5000) => {
			for (let i = 0; i < ms / 20 && !predicate(); i++) await wait(20)
			assert.isTrue(Boolean(predicate()), 'never reached: ' + what)
		}

		it("the tool's destroy mid-run ends the worker, the unload guard and the server's audio copy; the run answers false", async function() {
			const {instance, run, made, requests, guards} = start_run()
			await until(() => made[0]?.posted.length > 0)
			assert.strictEqual(instance.transcribe_worker, made[0], 'the run is in flight')
			assert.equal(guards.size, 1, 'the unload guard is armed')
			dispose_instance_scopes(instance, event_manager)
			assert.strictEqual(await run, false, 'nothing to save')
			assert.isTrue(made[0].terminated, 'the worker ends with the tool')
			assert.isNull(instance.transcribe_worker)
			assert.equal(guards.size, 0, 'no unload warning for a closed tool')
			assert.include(requests, 'delete_transcribable_audio_file', "the server's audio copy is deleted")
		})

		it('control: without a destroy the run keeps its worker', async function() {
			const {instance, run, made} = start_run()
			await until(() => made[0]?.posted.length > 0)
			let settled = false
			run.then(() => { settled = true })
			await wait(100)
			assert.isFalse(made[0].terminated)
			assert.isFalse(settled)
			dispose_instance_scopes(instance, event_manager) // end it
			assert.strictEqual(await run, false)
		})

		it('a run that FINISHES answers its text (its exit lets go of the tool without ending as a destroy)', async function() {
			const {instance, run, made, requests, guards} = start_run(
				(message) => message.options ? {status: 'end', data: {segments: [{start: 0, end: 0.1, text: 'hola'}]}} : null
			)
			const answer = await run
			assert.isArray(answer, 'the text, not false')
			assert.include(answer[0], 'hola')
			assert.isTrue(made[0].terminated)
			assert.equal(guards.size, 0)
			assert.include(requests, 'delete_transcribable_audio_file')
			// the tool's later destroy finds nothing of the run left to end
			const deletes = requests.filter((action) => action==='delete_transcribable_audio_file').length
			dispose_instance_scopes(instance, event_manager)
			assert.equal(requests.filter((action) => action==='delete_transcribable_audio_file').length, deletes)
		})

		it('the model-job watch belongs to the render pass: the next render stops its poll', async function() {
			this.timeout(25000)
			const instance = new tool_transcription()
			instance.transcription_component = {lang: 'lg-spa', data: {entries: []}, id: 'zz_text'}
			instance.lang_selector_node	= document.createElement('select')
			instance.context = {config: {
				transcriber_engine	: {value: [{name: 'whisper', type: 'browser'}]},
				transcriber_quality	: {value: [{name: 'zz_model', label: 'zz_model'}], default: 'zz_model'}
			}}
			instance.get_tool_label		= () => null
			instance.media_component	= {section_tipo: 'test3', section_id: 1, id: 'w12_media', model: 'component_av'}
			instance.get_model_sources	= async () => ({ok: true, data: {}})
			instance.download_model		= async () => ({ok: true, data: {}, background_job_id: 'zz_job'})
			const asked = []
			instance.get_background_job_status = async (id) => { asked.push(id); return {ok: true, data: {status: 'running'}} }
			const node = render_automatic_transcription({self: instance})
			document.body.appendChild(node)
			try {
				node.querySelector('.button_download_model').click()
				await until(() => asked.includes('zz_job'), 'control: the watch polls its job', 9000)
				renew_render_scope(instance, event_manager)
				const polled = asked.length
				await wait(5400)
				assert.equal(asked.length, polled, 'a re-rendered panel polls nothing for the old one')
			} finally {
				node.remove()
				dispose_instance_scopes(instance, event_manager)
			}
		})
	})
})

// @license-end
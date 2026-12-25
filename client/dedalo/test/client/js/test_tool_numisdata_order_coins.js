// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, after, assert */
/*eslint no-undef: "error"*/
'use strict';

/**
 * TEST_TOOL_TOOL_NUMISDATA_ORDER_COINS
 * Client-side coverage for the numismatic coin ordering/grouping tool.
 *
 * The tool's deeper render/open path needs a host section with the configured
 * coins / ordered_coins portals, the event_manager global, and a live drag/drop
 * DOM, none of which is guaranteed in the headless harness. This suite therefore
 * asserts the reliable, fixture-free contract that every tool shares:
 *   - the module exports a constructor named exactly as its model,
 *   - construction seeds the documented instance properties,
 *   - the prototype is wired with the common + tool-specific lifecycle methods.
 *
 * This is the locked client template (layer 1: module-load + construct + wiring).
 */

import {client_refusal} from '../../../core/common/js/api_error.js'
import {delete_instances} from '../../../core/common/js/instances.js'
import {component_radio_button} from '../../../core/component_radio_button/js/component_radio_button.js'
import {component_relation_related} from '../../../core/component_relation_related/js/component_relation_related.js'
import {order_coin_entries} from '../../../tools/tool_numisdata_order_coins/js/render_tool_numisdata_order_coins.js'
import {ORDER_COINS_TIPOS, tool_numisdata_order_coins} from '../../../tools/tool_numisdata_order_coins/js/tool_numisdata_order_coins.js'
import {ticked_coins} from '../../../tools/tool_numisdata_order_coins/js/coin_ticks.js'
import {discard_coin_status, render_column_original_copy} from '../../../tools/tool_numisdata_order_coins/js/view_coins_mosaic_portal.js'



describe('TOOL_NUMISDATA_ORDER_COINS CLIENT TEST', function() {

	this.timeout(10000)

	it('module exports the tool constructor', function() {
		assert.equal(typeof tool_numisdata_order_coins, 'function', 'expected tool_numisdata_order_coins to be a constructor function')
	})

	it('construct seeds the documented instance properties', function() {
		const instance = new tool_numisdata_order_coins()

		assert.equal(typeof instance, 'object', 'expected instance to be an object')
		// documented null-seeded common + tool-specific properties
		assert.equal(instance.id, null, 'expected id null')
		assert.equal(instance.model, null, 'expected model null')
		assert.equal(instance.mode, null, 'expected mode null')
		assert.equal(instance.node, null, 'expected node null')
		assert.equal(instance.ar_instances, null, 'expected ar_instances null')
		assert.equal(instance.caller, null, 'expected caller null')
		assert.equal(instance.source_lang, null, 'expected source_lang null')
		assert.equal(instance.target_lang, null, 'expected target_lang null')
		assert.equal(instance.relation_list, null, 'expected relation_list null')
	})

	it('prototype is wired with the lifecycle methods', function() {
		// common lifecycle delegated from tool_common / common
		assert.equal(typeof tool_numisdata_order_coins.prototype.render, 'function', 'expected render wired')
		assert.equal(typeof tool_numisdata_order_coins.prototype.destroy, 'function', 'expected destroy wired')
		assert.equal(typeof tool_numisdata_order_coins.prototype.refresh, 'function', 'expected refresh wired')
		// render mode delegated to render_tool_numisdata_order_coins
		assert.equal(typeof tool_numisdata_order_coins.prototype.edit, 'function', 'expected edit wired')
		// tool-specific overrides defined on the module
		assert.equal(typeof tool_numisdata_order_coins.prototype.init, 'function', 'expected init defined')
		assert.equal(typeof tool_numisdata_order_coins.prototype.build, 'function', 'expected build defined')
		assert.equal(typeof tool_numisdata_order_coins.prototype.assign_element, 'function', 'expected assign_element defined')
		assert.equal(typeof tool_numisdata_order_coins.prototype.set_original_copy, 'function', 'expected set_original_copy defined')
	})

	// RCX-172 / RCX-175: pre-WC-001 `.value` readers. The engine's data item
	// carries `entries` (component_data.ts buildDataItem) and no `value` key.
	describe('WC-001 entries readers', function() {

		it('discard_coin_status reads the stored status from entries (was always null via .value)', function() {
			const {discard, discard_list} = ORDER_COINS_TIPOS
			assert.strictEqual(discard_coin_status({tipo: discard, entries: [{section_id: '1', section_tipo: discard_list}]}), '1')
			assert.strictEqual(discard_coin_status({tipo: discard, entries: [{section_id: 2, section_tipo: discard_list}]}), '2')
			assert.strictEqual(discard_coin_status({tipo: discard, entries: []}), null)
			assert.strictEqual(discard_coin_status(undefined), null)
		})

		it('order_coin_entries sorts the portal entries by the measurement, nulls last, and keeps every coin', function() {
			const coins = [
				{section_id: '3', section_tipo: 'c'},
				{section_id: '1', section_tipo: 'c'},
				{section_id: '2', section_tipo: 'c'},
				{section_id: '4', section_tipo: 'c'}
			]
			const weights = [
				{tipo: 'w', section_id: '1', entries: [{id: 1, value: 8}]},
				{tipo: 'w', section_id: '2', entries: [{id: 1, value: 0.5}]},
				{tipo: 'w', section_id: '3', entries: []}
				// coin 4: no measurement item at all
			]
			const on = order_coin_entries(coins, weights, true)
			assert.deepEqual(on.map(el => el.section_id), ['2', '1', '3', '4'])
			assert.deepEqual(order_coin_entries(on, weights, false).map(el => el.section_id), ['1', '2', '3', '4'])
			assert.deepEqual(coins.map(el => el.section_id), ['3', '1', '2', '4'], 'the input array is not mutated')
		})
	})

	// RCX-172: 'Set Original / Copy' threw `entries[0]` of null on the first coin
	// (the instance was built WITHOUT its data) and wrote nothing, silently.
	// The component prototypes are patched for the case: the write is observed,
	// nothing reaches the server.
	describe('set_original_copy', function() {

		const discard_context = {
			model: 'component_radio_button', mode: 'edit', tipo: ORDER_COINS_TIPOS.discard,
			section_tipo: 'zzcoins_w12', lang: 'lg-nolan', section_lang: 'lg-nolan', type: 'component'
		}

		const with_patched = async function(change_value_answer, fn) {
			const saved = {
				rb_build	: component_radio_button.prototype.build,
				rb_change	: component_radio_button.prototype.change_value,
				rr_build	: component_relation_related.prototype.build,
				rr_change	: component_relation_related.prototype.change_value
			}
			const calls = []
			const build = async function(autoload) {
				// autoload fills the stored entry; a build without it leaves entries null
				this.data = autoload===true
					? {entries: [{id: 7, section_id: '2', section_tipo: ORDER_COINS_TIPOS.discard_list}]}
					: (this.data || {entries: null})
				this.status = 'built'
				return true
			}
			const change_value = async function(options) {
				calls.push({model: this.model, section_id: this.section_id, changed_data: options.changed_data})
				return change_value_answer
			}
			component_radio_button.prototype.build			= build
			component_radio_button.prototype.change_value	= change_value
			component_relation_related.prototype.build		= build
			component_relation_related.prototype.change_value = change_value
			try {
				return await fn(calls)
			} finally {
				component_radio_button.prototype.build			= saved.rb_build
				component_radio_button.prototype.change_value	= saved.rb_change
				component_relation_related.prototype.build		= saved.rr_build
				component_relation_related.prototype.change_value = saved.rr_change
			}
		}

		// the tile the mosaic really renders: two radios, ONE LABEL EACH (RCZ-208)
		const tile = (section_id, stored=null) => {
			const locator = {section_tipo: 'zzcoins_w12', section_id}
			const nodes = render_column_original_copy({
				locator,
				caller : {
					datum	: {
						context	: [discard_context],
						data	: [{tipo: ORDER_COINS_TIPOS.discard, section_id, entries: stored ? [{section_id: stored}] : []}]
					},
					caller	: {get_tool_label: () => null, ordered_coins: {datum: {data: []}}}
				}
			})
			const find = (name) => Object.assign(nodes.querySelector('input.input_' + name), {checked: true})
			return {find, shown: () => [...nodes.querySelectorAll('.label_original, .label_copy')].map(el => el.className)}
		}
		const radio = (section_id, name='original') => tile(section_id).find(name)

		const tool_with = () => {
			const tool = new tool_numisdata_order_coins()
			tool.coins = {datum: {context: [discard_context], data: []}}
			return tool
		}

		it('stores each coin\'s status against its loaded entry id and reports ok', async function() {
			await with_patched({ok: true}, async (calls) => {
				const original = radio('91001')
				const copy = radio('91002', 'copy')
				const result = await tool_with().set_original_copy({ar_original: [original], ar_copies: [copy]})
				assert.deepEqual(result, {ok: true, failed: []})
				const discards = calls.filter(c => c.model==='component_radio_button')
				assert.deepEqual(discards.map(c => [c.section_id, c.changed_data[0].id, c.changed_data[0].value.section_id]),
					[['91001', 7, '1'], ['91002', 7, '2']])
				const equivalents = calls.filter(c => c.model==='component_relation_related')
				assert.deepEqual(equivalents.map(c => c.changed_data), [[{action: 'insert', value: {section_id: '91002', section_tipo: 'zzcoins_w12'}}]], 'the copy is added, the stored links are not replaced (RDA-875)')
				assert.isTrue(original.label.classList.contains('label_original'))
				assert.isTrue(copy.label.classList.contains('label_copy'))
			})
		})

		it('a refused write is reported, and its coin is not styled as stored', async function() {
			// Q8.1: change_value answers an envelope — a refusal is client.refused
			await with_patched(client_refusal('busy', 'already saving'), async () => {
				const copy = radio('91003', 'copy')
				const result = await tool_with().set_original_copy({ar_original: [], ar_copies: [copy]})
				assert.deepEqual(result, {ok: false, failed: ['91003']})
				assert.isFalse(copy.label.classList.contains('label_copy'))
			})
		})

		it('a re-classified coin shows its new status and not the old one (RCZ-208)', async function() {
			await with_patched({ok: true}, async () => {
				for (const [was, now] of [['2', 'original'], ['1', 'copy']]) {
					const coin = tile('103', was)
					assert.deepEqual(coin.shown(), [was==='1' ? 'label_original' : 'label_copy'], 'the stored status')
					const inputs = [coin.find(now)]
					await tool_with().set_original_copy({
						ar_original	: now==='original' ? inputs : [],
						ar_copies	: now==='copy' ? inputs : []
					})
					assert.deepEqual(coin.shown(), ['label_' + now])
				}
			})
		})

		it('a tile built again keeps its tick and shows the status stored meanwhile (RDA-1065, RDA-1184)', async function() {
			const coins = {
				datum	: {
					context	: [discard_context],
					data	: [{tipo: ORDER_COINS_TIPOS.discard, section_id: '104', entries: [{section_id: '1'}]}]
				},
				data	: {entries: [{section_tipo: 'zzcoins_w12', section_id: '104'}]},
				caller	: {get_tool_label: () => null, ordered_coins: {datum: {data: []}}}
			}
			// in the document: a radio that is not in it sends no change event
			const page = document.createElement('div')
			document.body.appendChild(page)
			const build_tile = () => {
				page.replaceChildren(render_column_original_copy({locator: {section_tipo: 'zzcoins_w12', section_id: '104'}, caller: coins}))
				return page
			}
			try {
				build_tile().querySelector('input.input_copy').click()
				assert.isTrue(build_tile().querySelector('input.input_copy').checked, 'the tick is the portal\'s, not the tile\'s')
				assert.deepEqual(ticked_coins(coins, 'copy'), [{section_id: '104'}])

				await with_patched({ok: true}, async () => {
					const tool = tool_with()
					tool.coins = coins
					await tool.set_original_copy({ar_original: [], ar_copies: ticked_coins(coins, 'copy')})
				})
				const status = () => [...page.querySelectorAll('.label_original, .label_copy')].map(el => el.className)
				assert.deepEqual(status(), ['label_copy'], 'the tile on screen')
				build_tile()
				assert.deepEqual(status(), ['label_copy'], 'the tile built after a sort')
				assert.isFalse(page.querySelector('input.input_copy').checked)

				// emptied by hand: it is ticked no more
				const copy = page.querySelector('input.input_copy')
				copy.click()
				copy.label.click()
				assert.deepEqual(ticked_coins(coins, 'copy'), [])

				// the word beside an empty radio ticks it, and on the ticked one empties it (RDF-38)
				for (const status of ['original', 'copy']) {
					const input = page.querySelector('input.input_' + status)
					input.label.click()
					assert.isTrue(input.checked, status)
					assert.deepEqual(ticked_coins(coins, status), [{section_id: '104'}], status)
				}
				copy.label.click()
				assert.isFalse(copy.checked)
				assert.deepEqual(ticked_coins(coins, 'copy'), [])
			} finally {
				page.remove()
			}
		})

		after(function() {
			delete_instances({section_tipo: 'zzcoins_w12'})
		})
	})

})

// @license-end

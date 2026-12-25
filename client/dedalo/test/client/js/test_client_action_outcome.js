// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert, before, after, page_globals */
/*eslint no-undef: "error"*/

import { ApiError, is_api_error } from '../../../core/common/js/api_error.js';
import { data_manager } from '../../../core/common/js/data_manager.js';
import { event_manager } from '../../../core/common/js/event_manager.js';
import {
	deregister_unsaved_instance,
	get_unsaved_instances,
	register_unsaved_instance,
} from '../../../core/common/js/events.js';
import { ui } from '../../../core/common/js/ui.js';
import { component_filter_records } from '../../../core/component_filter_records/js/component_filter_records.js';
import { view_default_edit_filter_records } from '../../../core/component_filter_records/js/view_default_edit_filter_records.js';
import { component_geolocation } from '../../../core/component_geolocation/js/component_geolocation.js';
import { get_content_value as geolocation_content_value } from '../../../core/component_geolocation/js/view_default_edit_geolocation.js';
import { render_common_section } from '../../../core/section/js/render_common_section.js';
import { section } from '../../../core/section/js/section.js';
import {
	commit_selection,
	render_filters_selector,
} from '../../../core/services/service_autocomplete/js/view_default_autocomplete.js';
import { render_delete_record_dialog } from '../../../core/ts_object/js/render_ts_dialogs.js';
import { ts_object } from '../../../core/ts_object/js/ts_object.js';

/**
 * TEST_CLIENT_ACTION_OUTCOME
 * A client action READS its own outcome (P2-2 / CLI-16, CLI-17, CLI-18).
 *
 * Three surfaces that once played the visual grammar of success (or of nothing)
 * without waiting for the answer:
 *
 *  - ui.load_item_with_spinner: a THROWING loader used to leave the container
 *    it had already emptied EMPTY, console-only. It must now hold the engine's
 *    own error panel (`.api_error_panel`) where the node would have gone.
 *  - attach_to_modal size 'big': the scroll-offset restore was a GLOBAL one-shot
 *    'modal_close' subscription; a nested confirm's Cancel consumed it and
 *    scrolled the page back under the still-open big modal. It must fire only
 *    when the BIG modal itself closes.
 *  - service_autocomplete's default pick: `link_record` was fired and forgotten.
 *    A refusal from the caller's `link_records` door must reach the cataloguer.
 *
 * Backend-free: a synthetic loader, a stubbed window.scrollTo, and a fake caller
 * whose link_records answers a refusal.
 */

describe('CLIENT_ACTION_OUTCOME', function () {
	this.timeout(20000);

	describe("a throwing loader renders the engine's failure surface (CLI-17)", () => {
		it('leaves the error panel in the container, never an empty node', async () => {
			const container = ui.create_dom_element({
				element_type: 'div',
				class_name: 'test_spinner_container',
				parent: document.body,
			});
			container.appendChild(document.createTextNode('previous content'));

			const boom = new Error('loader exploded');
			// console noise is expected here (the helper logs the throw): silence it for the run
			const real_console_error = console.error;
			console.error = () => {};
			let returned;
			try {
				returned = await ui.load_item_with_spinner({
					container: container,
					label: 'test',
					callback: async () => {
						throw boom;
					},
				});
			} finally {
				console.error = real_console_error;
			}

			try {
				const panel = container.querySelector('.api_error_panel');
				assert.notEqual(panel, null, 'the container must hold the engine error panel');
				assert.equal(returned, panel, 'the helper returns the node it placed');
				assert.equal(
					panel.dataset.code,
					'client.render_failed',
					'a plain throw is minted as client.render_failed',
				);
				assert.notEqual(container.textContent.trim(), '', 'the container is not empty');
				assert.equal(
					container.textContent.includes('previous content'),
					false,
					'the old content was replaced, not preserved',
				);
				assert.equal(
					container.querySelector('.container_placeholder'),
					null,
					'the spinner placeholder is gone',
				);
			} finally {
				container.remove();
			}
		});

		it("keeps an ApiError's own code (the panel's affordance depends on it)", async () => {
			const container = ui.create_dom_element({
				element_type: 'div',
				parent: document.body,
			});
			const real_console_error = console.error;
			console.error = () => {};
			try {
				await ui.load_item_with_spinner({
					container: container,
					callback: async () => {
						throw new ApiError({ code: 'auth.not_logged' });
					},
				});
				const panel = container.querySelector('.api_error_panel');
				assert.notEqual(panel, null);
				assert.equal(panel.dataset.code, 'auth.not_logged');
				assert.equal(
					panel.classList.contains('not_logged_error'),
					true,
					'an auth.* code keeps the reload affordance',
				);
			} finally {
				console.error = real_console_error;
				container.remove();
			}
		});

		it("replace_container: the panel takes the CONTAINER's place", async () => {
			const parent = ui.create_dom_element({
				element_type: 'div',
				parent: document.body,
			});
			const container = ui.create_dom_element({
				element_type: 'div',
				class_name: 'to_be_replaced',
				parent: parent,
			});
			const real_console_error = console.error;
			console.error = () => {};
			try {
				await ui.load_item_with_spinner({
					container: container,
					replace_container: true,
					callback: async () => {
						throw new Error('x');
					},
				});
				assert.equal(
					parent.querySelector('.to_be_replaced'),
					null,
					'the container itself was replaced',
				);
				assert.notEqual(parent.querySelector('.api_error_panel'), null, 'by the error panel');
			} finally {
				console.error = real_console_error;
				parent.remove();
			}
		});

		// RCZ-229: the later load owns the container, whatever the earlier ends with
		it('a load superseded by a later one shows neither its node nor its failure', async () => {
			const container = document.createElement('div');
			document.body.appendChild(container);
			const real_console_error = console.error;
			console.error = () => {};
			try {
				let fail = null;
				const first = ui.load_item_with_spinner({
					container,
					callback: () =>
						new Promise((_resolve, reject) => {
							fail = reject;
						}),
				});
				await ui.load_item_with_spinner({
					container,
					callback: async () => Object.assign(document.createElement('p'), { textContent: 'last' }),
				});
				fail(new Error('read of a destroyed instance'));
				await first;
				await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
				assert.equal(container.querySelector('.api_error_panel'), null);
				assert.equal(container.textContent, 'last');

				// not superseded: a callback that emptied the container itself, then threw
				await ui.load_item_with_spinner({
					container,
					callback: async () => {
						container.replaceChildren();
						throw new Error('x');
					},
				});
				assert.notEqual(container.querySelector('.api_error_panel'), null, 'never a blank pane');
			} finally {
				console.error = real_console_error;
				container.remove();
			}
		});
	}); //end describe CLI-17

	describe("the big modal's scroll restore is keyed to ITS OWN close (CLI-18)", () => {
		let real_scroll_to;
		const calls = [];

		before(() => {
			real_scroll_to = window.scrollTo;
			window.scrollTo = (arg) => {
				calls.push(arg);
			};
		});
		after(() => {
			window.scrollTo = real_scroll_to;
		});

		it("a nested confirm's Cancel does not restore the scroll; the big modal's close does", async () => {
			calls.length = 0;

			// the big modal (transient: it hosts no editable data, so close() skips
			// the page-wide unsaved-data guard)
			const big = ui.attach_to_modal({
				header: 'big',
				body: ui.create_dom_element({ element_type: 'div', text_content: 'big body' }),
				size: 'big',
				transient: true,
			});
			assert.equal(big.dataset.size, 'big');

			// a confirm opened from inside it, then cancelled
			const confirmed = ui.confirm({ header: 'nested', body: 'cancel me' });
			// the confirm's footer is light DOM slotted into its own <dd-modal>
			await new Promise((resolve) => requestAnimationFrame(resolve));
			const confirm_modal = document.querySelector('dd-modal.dd_confirm');
			assert.notEqual(confirm_modal, null, 'the confirm dialog opened');
			const button_cancel = confirm_modal.querySelector('button[data-role="cancel"]');
			assert.notEqual(button_cancel, null, 'the confirm has a cancel button');
			button_cancel.click();
			const answer = await confirmed;
			assert.equal(answer, false, 'cancel resolves false');
			// let the confirm's own close sequence finish
			await new Promise((resolve) => setTimeout(resolve, 50));

			assert.equal(
				calls.length,
				0,
				"the nested dialog's close must not restore the page scroll under the still-open big modal",
			);
			assert.equal(big.isConnected, true, 'the big modal is still open');

			// now the big modal itself closes
			await big.close();
			await new Promise((resolve) => setTimeout(resolve, 50));
			assert.equal(calls.length, 1, "the big modal's own close restores the scroll exactly once");
			assert.equal(typeof calls[0].top, 'number');
		});

		it('a normal-size modal restores nothing', async () => {
			calls.length = 0;
			const normal = ui.attach_to_modal({
				header: 'normal',
				body: 'body',
				transient: true,
			});
			await normal.close();
			await new Promise((resolve) => setTimeout(resolve, 30));
			assert.equal(calls.length, 0);
		});
	}); //end describe CLI-18

	describe("the autocomplete pick surfaces the door's refusal (CLI-16)", () => {
		it('a refused link_records reaches the cataloguer with its reason', async () => {
			const locator = { section_tipo: 'test3', section_id: 7, label: 'Seven' };
			const seen = [];
			const fake_caller = {
				link_records: async (values) => {
					seen.push(values);
					return {
						linked: [],
						refused: [{ locator: values[0], reason: 'duplicate — already linked' }],
						total: 3,
					};
				},
			};
			const self = { caller: fake_caller };

			const notifications = [];
			const token = event_manager.subscribe('notification', (payload) =>
				notifications.push(payload),
			);
			try {
				const outcome = await commit_selection(self, locator);
				assert.equal(seen.length, 1, 'the door was called once');
				assert.deepEqual(
					seen[0],
					[locator],
					'with the picked locator as the one-element selection',
				);
				assert.equal(outcome.refused.length, 1, 'the outcome is returned to the handler');
				assert.equal(notifications.length, 1, 'ONE notification for the refusal');
				assert.equal(
					notifications[0].msg.includes('duplicate — already linked'),
					true,
					'carrying the reason',
				);
				assert.equal(notifications[0].msg.includes('test3_7'), true, 'and the locator');
			} finally {
				event_manager.unsubscribe(token);
			}
		});

		it('a landed pick says nothing', async () => {
			const fake_caller = {
				link_records: async (values) => ({ linked: values, refused: [], total: 1 }),
			};
			const notifications = [];
			const token = event_manager.subscribe('notification', (payload) =>
				notifications.push(payload),
			);
			try {
				const outcome = await commit_selection(
					{ caller: fake_caller },
					{ section_tipo: 'test3', section_id: 1 },
				);
				assert.equal(outcome.linked.length, 1);
				assert.equal(notifications.length, 0, 'no toast on success');
			} finally {
				event_manager.unsubscribe(token);
			}
		});

		it('a caller without the door is refused loudly, never dropped', async () => {
			const real_console_error = console.error;
			console.error = () => {};
			try {
				const outcome = await commit_selection(
					{ caller: null },
					{ section_tipo: 'test3', section_id: 1 },
				);
				assert.equal(outcome.linked.length, 0);
				assert.equal(outcome.refused.length, 1);
				assert.equal(outcome.refused[0].reason, 'caller_without_link_records');
			} finally {
				console.error = real_console_error;
			}
		});
	}); //end describe CLI-16

	describe('a record form stores what the user typed, once', () => {
		// the four inputs of an empty geolocation, with no map
		const make_coordinates = () => {
			const self = Object.create(component_geolocation.prototype);
			Object.assign(self, {
				model: 'component_geolocation',
				tipo: 'test100',
				permissions: 2,
				current_value: [],
				data: { entries: [] },
				show_interface: {},
				context: {},
				events_tokens: [],
				default_view: { lat: 20, lon: 0, zoom: 2 },
			});
			const node = geolocation_content_value(0, null, self);
			const type = (name, text) => {
				const input = node.querySelector(`input[data-name="${name}"]`);
				input.value = text;
				input.dispatchEvent(new Event('change'));
				return input;
			};
			return { self, type };
		};

		it("a decimal comma is read as a point; '41.38 N' is refused where it was typed (RDA-882)", () => {
			const { self, type } = make_coordinates();
			const lat = type('lat', '41,3874');
			assert.strictEqual(self.current_value[0].lat, 41.3874, 'the whole number, not 41');
			assert.equal(lat.value, '41.3874', 'the field shows what is held');

			const refused = type('lat', '41.38 N');
			assert.strictEqual(self.current_value[0].lat, 41.3874, 'nothing written');
			assert.equal(refused.value, '41.38 N', 'the text stays to be corrected');
			assert.equal(refused.getAttribute('aria-invalid'), 'true');

			type('lat', '41.38');
			assert.strictEqual(self.current_value[0].lat, 41.38);
			assert.isFalse(refused.hasAttribute('aria-invalid'));
		});

		it('Enter in a new row of the records filter is one save (RDA-901)', async () => {
			const self = Object.create(component_filter_records.prototype);
			Object.assign(self, {
				model: 'component_filter_records',
				mode: 'edit',
				permissions: 2,
				show_interface: {},
				context: {},
				data: { entries: [], datalist: [{ tipo: 'test3', label: 'zz section' }] },
			});
			const saves = [];
			self.change_value = async (options) => saves.push(...options.changed_data);

			const node = await view_default_edit_filter_records.render(self, { render_level: 'content' });
			const input = node.querySelector('.input_value');
			input.value = '5,7';
			// what a browser fires for Enter in an edited text input
			input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
			input.dispatchEvent(new Event('change'));
			input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter' }));
			await new Promise((resolve) => setTimeout(resolve, 20));

			assert.deepEqual(saves, [
				{ action: 'update', id: null, value: { tipo: 'test3', value: [5, 7] }, key: 0 },
			]);
		});

		it('a filter value the browser has not seen comes up ticked; an unticked one stays so (RDA-904)', () => {
			const id_base = `zz_picker_${Date.now()}`;
			const old_key = `service_autocomplete_${id_base}`;
			const new_key = `service_autocomplete_unticked_${id_base}`;
			const render = (ar_search_section_tipo) => {
				const self = {
					id_base,
					list_name: 'zz_list',
					ar_search_section_tipo,
					ar_filter_by_list: [],
					autocomplete_search: async () => ({ ok: true, data: null }),
					request_config_object: {
						sqo: { section_tipo: ar_search_section_tipo.map((tipo) => ({ tipo, label: tipo })) },
					},
					rqo_search: { sqo_options: {} },
				};
				const node = render_filters_selector(self);
				return { self, box: (tipo) => node.querySelector(`input[id="${tipo}"]`) };
			};
			try {
				// the list an older client left: the ids it knew as ticked
				localStorage.setItem(old_key, JSON.stringify(['test3']));
				const first = render(['test3', 'test65']);
				assert.isTrue(first.box('test65').checked, 'not in the old list, still ticked');

				localStorage.setItem(new_key, JSON.stringify(['test3']));
				const second = render(['test3', 'test65', 'test38']);
				assert.isFalse(second.box('test3').checked, 'the user unticked it');
				assert.isTrue(second.box('test38').checked, 'a new section');
				assert.deepEqual(second.self.ar_search_section_tipo, ['test65', 'test38']);
			} finally {
				localStorage.removeItem(old_key);
				localStorage.removeItem(new_key);
			}
		});
	});

	describe('a delete takes its own record along, and says what happens to the published copy', () => {
		const modals = () => [...document.querySelectorAll('dd-modal')];

		it("'Delete data' with text still pending leaves nothing to write back (RDA-913)", async () => {
			const make_field = (section_id) => ({
				model: 'component_input_text',
				section_tipo: 'test3',
				section_id,
				data: { changed_data: [{ action: 'update', id: 1, value: 'zz pending' }] },
			});
			const emptied = make_field(41);
			const other = make_field(42);
			const self = Object.create(section.prototype);
			Object.assign(self, {
				model: 'section',
				tipo: 'test3',
				section_tipo: 'test3',
				section_id: 41,
			});

			const native_request = data_manager.request;
			const native_active = page_globals.component_active;
			let committed = false;
			page_globals.component_active = {
				// the text still in the field is taken in only when it is asked for
				commit_typing: async () => {
					committed = true;
					register_unsaved_instance(emptied);
				},
			};
			register_unsaved_instance(other);
			data_manager.request = async () => ({ ok: true, data: [41] });
			try {
				assert.isTrue(
					await self.delete_section({
						sqo: { section_tipo: ['test3'], filter_by_locators: [] },
						delete_mode: 'delete_data',
					}),
				);
				assert.isTrue(committed, 'the typing was taken in first');
				const waiting = get_unsaved_instances();
				assert.isFalse(waiting.includes(emptied), 'the emptied record has nothing to send');
				assert.isTrue(waiting.includes(other), "another record's edit stays");
				assert.isEmpty(emptied.data.changed_data ?? []);
			} finally {
				data_manager.request = native_request;
				page_globals.component_active = native_active;
				deregister_unsaved_instance(emptied);
				deregister_unsaved_instance(other);
			}
		});

		it('the record dialog states both cases and offers no choice (RDA-887)', async () => {
			const modal = await render_common_section.render_delete_record_dialog({
				section: {
					label: 'zz',
					section_tipo: 'test3',
					section_id: 1,
					ar_instances: [],
					events_tokens: [],
					delete_section: async () => true,
				},
				section_id: 1,
				section_tipo: 'test3',
				sqo: {},
			});
			try {
				const notes = [...modal.querySelectorAll('.published_copy_note')];
				assert.lengthOf(notes, 2, 'delete the record, delete its data');
				assert.notEqual(notes[0].textContent, notes[1].textContent);
				assert.isNull(modal.querySelector('input[type="checkbox"]'));
			} finally {
				modal.remove();
			}
		});

		it('a registry record is not offered an emptying the server refuses (RDA-1426)', async () => {
			for (const [tipo, buttons] of [
				['test3', 2],
				['hierarchy1', 1],
				['ontology35', 1],
			]) {
				const modal = await render_common_section.render_delete_record_dialog({
					section: {
						label: 'zz',
						section_tipo: tipo,
						get_total: async () => 3, // batch mode: the list's Delete button
						ar_instances: [],
						events_tokens: [],
						delete_section: async () => true,
					},
					section_id: null,
					section_tipo: tipo,
					sqo: {},
				});
				try {
					assert.lengthOf([...modal.querySelectorAll('button.remove')], buttons, tipo);
					assert.isOk(
						modal.querySelector('button.danger.remove'),
						`${tipo}: the record delete stays`,
					);
					assert.lengthOf([...modal.querySelectorAll('.published_copy_note')], buttons, tipo);
				} finally {
					modal.remove();
				}
			}
		});

		it('the thesaurus dialog states it too, and the request carries no choice (RDA-887)', async () => {
			const self = Object.create(ts_object.prototype);
			Object.assign(self, {
				section_tipo: 'test3',
				section_id: 1,
				permissions: 2,
				ar_instances: [],
				events_tokens: [],
			});
			const before = new Set(modals());
			render_delete_record_dialog({
				self,
				section_id: 1,
				section_tipo: 'test3',
				has_descriptor_children: false,
			});
			await new Promise((resolve) => setTimeout(resolve, 50));
			const modal = modals().find((el) => !before.has(el));
			const native_request = data_manager.request;
			const bodies = [];
			data_manager.request = async (options) => {
				bodies.push(options.body);
				return { ok: true, data: [1] };
			};
			try {
				assert.lengthOf([...modal.querySelectorAll('.published_copy_note')], 1);
				assert.isNull(modal.querySelector('input[type="checkbox"]'));
				await self.delete_term_record({ section_tipo: 'test3', section_id: 1 });
				const body = bodies.find((el) => el.action === 'delete');
				assert.isOk(body, 'the delete was sent');
				assert.notInclude(JSON.stringify(body), 'delete_diffusion_records');
			} finally {
				data_manager.request = native_request;
				modal?.remove();
			}
		});
	});

	describe('sanity: the client error model used above', () => {
		it('an ApiError is recognised as one', () => {
			assert.equal(is_api_error(new ApiError({ code: 'client.render_failed' })), true);
		});
	});
}); //end describe CLIENT_ACTION_OUTCOME

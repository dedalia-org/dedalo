// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert, page_globals */
/*eslint no-undef: "error"*/

/**
 * TEST_CLIENT_LOCAL_DOORS (Q8.1 — P1-3, P2-25, P2-27; 2026-12-19 audit)
 * The client's request DOORS answer an envelope, whatever happened:
 *
 *  - a server FAILURE        → the failure envelope (request_failed);
 *  - a local REFUSAL         → `client.refused` (request_failed, details.reason);
 *  - a SKIP (nothing to send) → a success envelope with the skip marker
 *                               (request_skipped, skip_reason);
 *  - a SUCCESS               → the server's envelope.
 *
 * Before the fix every local exit answered `false` (or a `{result:false}`), which
 * `request_failed` reads as SUCCESS: a refused dataframe pairing opened the
 * editor on an orphan target (P1-3), preset field saves were never judged
 * (P2-25), the autocomplete cached what no server answered (P2-27).
 *
 * WHY THESE ASSERTIONS. Each case judges the door's answer only through the
 * public judges (request_failed / request_skipped / skip_reason) and the WIRE
 * the door sent (a stubbed window.fetch records every request). Every refusal /
 * skip case is red on the pre-fix code (it answered `false` or threw); every
 * rollback case is red there too (no delete was ever sent).
 *
 * NO DB WRITE: every save / create / delete is answered by the stub and never
 * reaches the server; only reads (component builds) go through.
 */

import {
	CLIENT_ERROR,
	client_refusal,
	client_skipped,
	request_failed,
	request_skipped,
	skip_reason,
} from '../../../core/common/js/api_error.js';
import { event_manager } from '../../../core/common/js/event_manager.js';
import { reset_unsaved_data } from '../../../core/common/js/events.js';
import { get_instance } from '../../../core/common/js/instances.js';
import { assemble_record, assembly_partial } from '../../../core/common/js/record_assembly.js';
import { clear_create_holds } from '../../../core/common/js/unknown_outcome.js';
import { get_json_langs, JSON_LANGS_TIMEOUT_MS } from '../../../core/common/js/utils/util.js';
import { component_dataframe } from '../../../core/component_dataframe/js/component_dataframe.js';
import { attach_new_frame } from '../../../core/component_dataframe/js/view_default_list_dataframe.js';
import {
	component_password,
	save_password,
} from '../../../core/component_password/js/component_password.js';
import { component_security_access } from '../../../core/component_security_access/js/component_security_access.js';
import { component_text_area } from '../../../core/component_text_area/js/component_text_area.js';
import { get_active_style, save_active_style } from '../../../core/page/js/active_style.js';
import { create_new_search_preset } from '../../../core/search/js/search_user_presets.js';
import { service_autocomplete } from '../../../core/services/service_autocomplete/js/service_autocomplete.js';
import { execute_search_render } from '../../../core/services/service_autocomplete/js/view_default_autocomplete.js';
import { create_new_export_preset } from '../../../tools/tool_export/js/export_user_presets.js';
import { create_new_layout } from '../../../tools/tool_print/js/print_layout_presets.js';

// wire stub ----------------------------------------------------------------

const respond = (status, body) =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

// a toast-policy failure (never a page-level action that would take the frame)
const failure = () =>
	respond(400, {
		ok: false,
		request_id: 'rq-local-doors',
		error: { code: 'request.invalid_data', message: 'refused by the stub', retryable: false },
	});

// the save echo: the saved component's own record, as the server answers it
const save_echo = (body) =>
	respond(200, {
		ok: true,
		request_id: 'rq-local-doors',
		data: {
			context: [],
			data: [
				{
					tipo: body.source.tipo,
					section_tipo: body.source.section_tipo,
					section_id: body.source.section_id,
					lang: body.source.lang,
					entries: [],
				},
			],
		},
	});

/**
 * WITH_WIRE
 * Answers every write action (save / create / delete) from `answers[action]`
 * and records it; reads go to the server.
 */
const with_wire = async (answers, fn) => {
	const original_fetch = window.fetch;
	const sent = [];
	window.fetch = async (url, init) => {
		let body = null;
		try {
			body = JSON.parse(init?.body ?? 'null');
		} catch (_e) {
			body = null;
		}
		const action = body?.action;
		if (action === 'save' || action === 'create' || action === 'delete') {
			sent.push(body);
			const answer = answers[action];
			if (!answer) {
				throw new Error(`test_client_local_doors: unstubbed write ${action}`);
			}
			return answer(body, sent);
		}
		return original_fetch(url, init);
	};
	try {
		return await fn(sent);
	} finally {
		window.fetch = original_fetch;
		reset_unsaved_data();
		clear_create_holds();
	}
};

const of_action = (sent, action) => sent.filter((body) => body.action === action);

const assert_refused = (answer, reason) => {
	assert.isTrue(request_failed(answer), 'a refusal is a failure envelope');
	assert.strictEqual(answer.error.code, CLIENT_ERROR.REFUSED);
	assert.strictEqual(answer.error.details?.reason, reason);
};

const assert_skipped = (answer, reason) => {
	assert.isFalse(request_failed(answer), 'a skip is not a failure');
	assert.isTrue(request_skipped(answer), 'the skip marker is readable');
	assert.strictEqual(skip_reason(answer), reason);
};

let seq = 0;
const field_instance = async () => {
	const instance = await get_instance({
		model: 'component_input_text',
		tipo: 'test52',
		section_tipo: 'test3',
		section_id: 1,
		mode: 'edit',
		lang: page_globals.dedalo_data_lang,
		id_variant: `local_doors_${Date.now()}_${++seq}`,
	});
	await instance.build(true);
	return instance;
};

const insert_item = (text) =>
	Object.freeze({
		action: 'insert',
		id: null,
		key: null,
		value: { value: text, lang: page_globals.dedalo_data_lang },
	});

describe('Q8.1 LOCAL DOORS: always an envelope', function () {
	this.timeout(30000);

	describe('component_common.save', () => {
		it('a server failure answers the failure envelope', async () => {
			const instance = await field_instance();
			await with_wire({ save: failure }, async (sent) => {
				const answer = await instance.save([insert_item('a')]);
				assert.isTrue(request_failed(answer));
				assert.strictEqual(answer.error.code, 'request.invalid_data');
				assert.strictEqual(of_action(sent, 'save').length, 1);
			});
			instance.failed_changed_data = null;
		});

		it('a local refusal (already saving) answers client.refused — nothing sent', async () => {
			const instance = await field_instance();
			await with_wire({ save: save_echo }, async (sent) => {
				instance.saving = true;
				try {
					const answer = await instance.save([insert_item('b')]);
					assert_refused(answer, 'busy');
				} finally {
					instance.saving = false;
				}
				assert.strictEqual(sent.length, 0);
			});
		});

		it('nothing to save answers a SKIP — nothing sent', async () => {
			const instance = await field_instance();
			await with_wire({ save: save_echo }, async (sent) => {
				const answer = await instance.save([]);
				assert_skipped(answer, 'nothing_to_save');
				assert.strictEqual(sent.length, 0);
			});
		});

		it('CONTROL: a stored save is neither failed nor skipped', async () => {
			const instance = await field_instance();
			await with_wire({ save: save_echo }, async (sent) => {
				const answer = await instance.save([insert_item('c')]);
				assert.isFalse(request_failed(answer));
				assert.isFalse(request_skipped(answer));
				assert.strictEqual(of_action(sent, 'save').length, 1);
			});
		});
	});

	describe('component_common.change_value', () => {
		it('a server failure answers the failure envelope', async () => {
			const instance = await field_instance();
			await with_wire({ save: failure }, async () => {
				const answer = await instance.change_value({
					changed_data: [insert_item('d')],
					refresh: false,
				});
				assert.isTrue(request_failed(answer));
				assert.strictEqual(answer.error.code, 'request.invalid_data');
			});
			instance.failed_changed_data = null;
		});

		it('a malformed changed_data answers client.refused (it used to throw)', async () => {
			const instance = await field_instance();
			await with_wire({ save: save_echo }, async (sent) => {
				const answer = await instance.change_value({
					changed_data: { action: 'insert' },
					refresh: false,
				});
				assert_refused(answer, 'invalid_changed_data');
				assert.strictEqual(sent.length, 0);
			});
		});

		it('a cancelled remove dialog answers a SKIP — nothing sent', async () => {
			const instance = await field_instance();
			await with_wire({ save: save_echo }, async (sent) => {
				const answer = await instance.change_value({
					changed_data: [Object.freeze({ action: 'clear', id: null, value: null })],
					refresh: false,
					remove_dialog: () => false,
				});
				assert_skipped(answer, 'cancelled');
				assert.strictEqual(sent.length, 0);
			});
		});

		it('CONTROL: a stored change is neither failed nor skipped', async () => {
			const instance = await field_instance();
			await with_wire({ save: save_echo }, async () => {
				const answer = await instance.change_value({
					changed_data: [insert_item('e')],
					refresh: false,
				});
				assert.isFalse(request_failed(answer));
				assert.isFalse(request_skipped(answer));
			});
		});
		it('a queued call behind a cancelled one still runs: every exit drains the queue', async () => {
			// red when the cancelled (drained) call returned before the body's
			// finally: the third call's promise never settled and its save never left
			const instance = await field_instance();
			await with_wire({ save: save_echo }, async (sent) => {
				const first = instance.change_value({ changed_data: [insert_item('q1')], refresh: false });
				const second = instance.change_value({
					changed_data: [Object.freeze({ action: 'clear', id: null, value: null })],
					refresh: false,
					remove_dialog: () => false,
				});
				const third = instance.change_value({ changed_data: [insert_item('q3')], refresh: false });
				const settled = await Promise.race([
					Promise.all([first, second, third]),
					new Promise((resolve) => setTimeout(() => resolve('pending'), 8000)),
				]);
				assert.notStrictEqual(settled, 'pending', 'every queued caller settles');
				const [, second_answer, third_answer] = settled;
				assert_skipped(second_answer, 'cancelled');
				assert.isFalse(request_failed(third_answer));
				assert.isFalse(request_skipped(third_answer));
				assert.strictEqual(of_action(sent, 'save').length, 2, 'q1 and q3 saved');
			});
		});
	});

	describe('component_dataframe.create_new_section (P1-3: ONE save — no orphan target, no editor on a refusal)', () => {
		// a slot: create_new_section reads these; the wire is the stub
		const make_slot = () => {
			const slot = Object.create(component_dataframe.prototype);
			Object.assign(slot, {
				id_base: `local_doors_slot_${Date.now()}_${++seq}`,
				type: 'component',
				model: 'component_dataframe',
				tipo: 'test_slot',
				section_tipo: 'test3',
				section_id: 1,
				mode: 'list',
				lang: 'lg-nolan',
				caller: null,
				caller_dataframe: {
					section_tipo: 'test3',
					section_id: 1,
					main_component_tipo: 'test52',
					id_key: 4,
				},
				data: { entries: [] },
				request_config_object: { sqo: { section_tipo: [{ tipo: 'test3' }] } },
				refreshes: [],
			});
			slot.refresh = async (options) => {
				slot.refreshes.push(options);
				return true;
			};
			return slot;
		};
		// the server's answer to the one save: the slot echo + the new record (WC-081)
		const stored = () =>
			respond(200, {
				ok: true,
				request_id: 'rq-frame',
				data: { context: [], data: [], created_section_id: 990001 },
			});
		// the whole gesture is ONE save carrying add_new_element with the slot's
		// caller_dataframe: the server creates the record and its pairing in one
		// transaction — no client create, no client delete (red before the fix,
		// which sent `create`, then an insert save, then a delete to roll back)
		const assert_one_save = (sent) => {
			assert.strictEqual(of_action(sent, 'create').length, 0, 'no separate create');
			assert.strictEqual(of_action(sent, 'delete').length, 0, 'nothing to roll back');
			const saves = of_action(sent, 'save');
			assert.strictEqual(saves.length, 1, 'one save');
			assert.deepEqual(saves[0].data.changed_data, [
				{ action: 'add_new_element', id: null, value: 'test3' },
			]);
			assert.strictEqual(
				saves[0].source.caller_dataframe.id_key,
				4,
				'the pairing rides the source',
			);
			assert.strictEqual(saves[0].source.caller_dataframe.main_component_tipo, 'test52');
		};

		it('a server-refused save answers its failure; attach_new_frame opens NO editor', async () => {
			const slot = make_slot();
			await with_wire({ save: failure }, async (sent) => {
				const opened = await attach_new_frame(slot, { id_key: 4, main_component_tipo: 'test52' });
				assert.isFalse(opened, 'no editor when nothing was created');
				assert_one_save(sent);
				assert.strictEqual(slot.refreshes.length, 0, 'nothing stored, nothing re-read');
			});
		});

		it('a permission refusal is SHOWN once: perm.denied is no silent dead click', async () => {
			// red before: the failure was returned undispatched, and the page's own
			// listener draws nothing for a page-panel code (perm.* → no_access_page)
			const slot = make_slot();
			const denied = () =>
				respond(403, {
					ok: false,
					request_id: 'rq-frame-denied',
					error: {
						code: 'perm.denied',
						message: `frame target refused ${slot.id_base}`,
						retryable: false,
					},
				});
			const shown = [];
			const token = event_manager.subscribe('notification', (payload) => shown.push(payload));
			try {
				await with_wire({ save: denied }, async (sent) => {
					const opened = await attach_new_frame(slot, { id_key: 4, main_component_tipo: 'test52' });
					assert.isFalse(opened);
					assert_one_save(sent);
				});
				assert.strictEqual(shown.length, 1, 'one notification');
			} finally {
				event_manager.unsubscribe(token);
			}
		});

		it('a refused creation is not kept to resend: the next gesture sends ONE add_new_element', async () => {
			const slot = make_slot();
			await with_wire({ save: failure }, async () => {
				const first = await slot.create_new_section({ data: { id_key: 4 } });
				assert.isTrue(request_failed(first));
			});
			await with_wire({ save: stored }, async (sent) => {
				const second = await slot.create_new_section({ data: { id_key: 4 } });
				assert.isFalse(request_failed(second));
				assert_one_save(sent);
			});
		});

		it('a double click shares the running creation: a SKIP (in_flight_creation), one save', async () => {
			const slot = make_slot();
			await with_wire({ save: stored }, async (sent) => {
				const [first, second] = await Promise.all([
					slot.create_new_section({ data: { id_key: 4 } }),
					slot.create_new_section({ data: { id_key: 4 } }),
				]);
				assert.isFalse(request_failed(first));
				assert.isFalse(request_skipped(first));
				assert_skipped(second, 'in_flight_creation');
				assert_one_save(sent);
			});
		});

		it('pending caller changes are saved first: a SKIP (caller_saved_first), nothing sent', async () => {
			const slot = make_slot();
			slot.caller = {
				data: { changed_data: [insert_item('f')] },
				change_value: async () => ({ ok: true, data: null }),
			};
			await with_wire({ save: stored }, async (sent) => {
				const opened = await attach_new_frame(slot, { id_key: 6, main_component_tipo: 'test52' });
				assert.isFalse(opened);
				const answer = await slot.create_new_section({
					data: { id_key: 6, main_component_tipo: 'test52' },
				});
				assert_skipped(answer, 'caller_saved_first');
				assert.strictEqual(sent.length, 0);
			});
		});

		it('CONTROL: a stored frame answers the save success; the slot renders the answer', async () => {
			const slot = make_slot();
			await with_wire({ save: stored }, async (sent) => {
				const answer = await slot.create_new_section({ data: { id_key: 4 } });
				assert.isFalse(request_failed(answer));
				assert.isFalse(request_skipped(answer));
				assert.strictEqual(answer.data.created_section_id, 990001);
				assert.strictEqual(slot.refreshes.length, 1);
				assert.strictEqual(slot.refreshes[0].tmp_api_response, answer);
				assert_one_save(sent);
			});
		});
	});

	describe('record assembly (P2-25: every field answer judged, rollback on refusal)', () => {
		const field = {
			tipo: 'test52',
			model: 'component_input_text',
			changed_data: [insert_item('g')],
		};

		it('a refused field rolls the record back and answers the failure', async () => {
			await with_wire(
				{
					save: failure,
					delete: () => respond(200, { ok: true, request_id: 'rq', data: [990002] }),
				},
				async (sent) => {
					const answer = await assemble_record({
						section_tipo: 'test3',
						section_id: 990002,
						fields: [field],
					});
					assert.isTrue(request_failed(answer));
					const deletes = of_action(sent, 'delete');
					assert.strictEqual(deletes.length, 1);
					assert.strictEqual(Number(deletes[0].source.section_id), 990002);
					assert.isNull(assembly_partial(answer));
				},
			);
		});

		it('CONTROL: stored fields answer success with the section_id; nothing deleted', async () => {
			await with_wire({ save: save_echo, delete: failure }, async (sent) => {
				const answer = await assemble_record({
					section_tipo: 'test3',
					section_id: 990003,
					fields: [field],
				});
				assert.isFalse(request_failed(answer));
				assert.strictEqual(answer.data, 990003);
				assert.strictEqual(of_action(sent, 'delete').length, 0);
			});
		});

		it('print layout: a refused blob save answers false and deletes the new dd25 record', async () => {
			await with_wire(
				{
					create: () => respond(200, { ok: true, request_id: 'rq', data: 990004 }),
					save: failure,
					delete: () => respond(200, { ok: true, request_id: 'rq', data: [990004] }),
				},
				async (sent) => {
					const answer = await create_new_layout({
						self: { target_section_tipo: ['test3'] },
						name: 'local_doors',
						layout: {},
					});
					assert.strictEqual(answer, false, 'no template id for a half-made record');
					const deletes = of_action(sent, 'delete');
					assert.strictEqual(deletes.length, 1);
					assert.strictEqual(deletes[0].source.section_tipo, 'dd25');
					assert.strictEqual(Number(deletes[0].source.section_id), 990004);
				},
			);
		});

		it('search preset: refused field saves answer false and delete the new preset record', async () => {
			const panel = {
				target_section_tipo: ['test3'],
				section_tipo: 'test3',
				parse_dom_to_json_filter: () => ({ filter: { $and: [] } }),
			};
			await with_wire(
				{
					create: () => respond(200, { ok: true, request_id: 'rq', data: 990005 }),
					save: failure,
					delete: () => respond(200, { ok: true, request_id: 'rq', data: [990005] }),
				},
				async (sent) => {
					const answer = await create_new_search_preset({ self: panel, section_tipo: 'dd623' });
					assert.strictEqual(answer, false);
					assert.strictEqual(of_action(sent, 'save').length, 3, 'every field was sent');
					const deletes = of_action(sent, 'delete');
					assert.strictEqual(deletes.length, 1);
					assert.strictEqual(deletes[0].source.section_tipo, 'dd623');
				},
			);
		});

		it('search preset, double click: the shared gesture answers the rolled-back outcome too', async () => {
			const panel = {
				target_section_tipo: ['test3'],
				section_tipo: 'test3',
				parse_dom_to_json_filter: () => ({ filter: { $and: [] } }),
			};
			await with_wire(
				{
					create: () => respond(200, { ok: true, request_id: 'rq', data: 990007 }),
					save: failure,
					delete: () => respond(200, { ok: true, request_id: 'rq', data: [990007] }),
				},
				async (sent) => {
					const answers = await Promise.all([
						create_new_search_preset({ self: panel, section_tipo: 'dd623' }),
						create_new_search_preset({ self: panel, section_tipo: 'dd623' }),
					]);
					// red before: the second gesture got 990007 — a record the first deleted
					assert.deepEqual(answers, [false, false]);
					assert.strictEqual(of_action(sent, 'create').length, 1, 'one creation, shared');
					assert.strictEqual(of_action(sent, 'delete').length, 1);
				},
			);
		});

		it('export preset: a refused field answers false and deletes the new dd1781 record', async () => {
			await with_wire(
				{
					create: () => respond(200, { ok: true, request_id: 'rq', data: 990006 }),
					save: failure,
					delete: () => respond(200, { ok: true, request_id: 'rq', data: [990006] }),
				},
				async (sent) => {
					const answer = await create_new_export_preset({
						self: { target_section_tipo: ['test3'], node: document.createElement('div') },
						section_tipo: 'dd1781',
					});
					assert.strictEqual(answer, false, 'no id for a half-made preset');
					assert.strictEqual(of_action(sent, 'save').length, 3, 'every field was sent');
					const deletes = of_action(sent, 'delete');
					assert.strictEqual(deletes.length, 1);
					assert.strictEqual(deletes[0].source.section_tipo, 'dd1781');
					assert.strictEqual(Number(deletes[0].source.section_id), 990006);
				},
			);
		});

		it('a field whose build THROWS is a failure: the record still rolls back', async () => {
			await with_wire(
				{ delete: () => respond(200, { ok: true, request_id: 'rq', data: [990008] }) },
				async (sent) => {
					const answer = await assemble_record({
						section_tipo: 'test3',
						section_id: 990008,
						// no such model: the instance cannot be made — a throw, never a reject
						fields: [{ tipo: 'test52', model: 'component_no_such_model', changed_data: [] }],
					});
					assert.isTrue(request_failed(answer));
					assert.strictEqual(of_action(sent, 'delete').length, 1, 'rolled back');
				},
			);
		});
	});

	describe('callers judge the answer, not its truthiness (Q8.1 migrations)', () => {
		const refused = () => client_refusal('busy', 'x');
		const stored_answer = () => ({ ok: true, request_id: 'rq', data: { context: [], data: [] } });

		it('security_access.save_changes keeps the saved baseline on a refusal or a skip', async () => {
			const access = Object.create(component_security_access.prototype);
			access.filled_value = [{ tipo: 'test52', section_tipo: 'test3', value: 2 }];
			const answers = [refused(), client_skipped('unchanged'), stored_answer()];
			access.change_value = async () => answers.shift();
			access.saved_values = new Map([['test52_test3', 1]]);
			await access.save_changes(); // refused: the baseline is NOT the unsaved value
			assert.strictEqual(access.saved_values.get('test52_test3'), 1);
			await access.save_changes(); // skipped: nothing was stored
			assert.strictEqual(access.saved_values.get('test52_test3'), 1);
			await access.save_changes(); // stored: the new baseline
			assert.strictEqual(access.saved_values.get('test52_test3'), 2);
		});

		it('text_area.save_value clears is_data_changed only for what is stored', async () => {
			const area = Object.create(component_text_area.prototype);
			Object.assign(area, {
				lang: 'lg-spa',
				data: { entries: [{ id: 1, lang: 'lg-spa', value: 'a' }] },
				preprocess_text_to_save: async (text) => text,
			});
			const run = async (answer) => {
				area.is_data_changed = true;
				area.change_value = async () => answer;
				await area.save_value(0, 'b');
				return area.is_data_changed;
			};
			assert.isTrue(await run(refused()), 'a refusal saved nothing');
			assert.isTrue(await run(client_skipped('superseded')), 'a superseded edit saved nothing');
			assert.isFalse(await run(client_skipped('unchanged')), 'already stored');
			assert.isFalse(await run(stored_answer()), 'stored');
		});

		it('save_password: a skip is "not saved", a refusal names its code', async () => {
			const password = Object.create(component_password.prototype);
			Object.assign(password, {
				data: { entries: [], changed_data: [] },
				set_changed_data: () => {},
			});
			const strong = 'Kq7#vT2!mZ9$xR4w';
			password.change_value = async () => client_skipped('superseded');
			const skipped = await save_password(password, strong);
			assert.isFalse(skipped.ok, 'a skip stored nothing');
			assert.strictEqual(skipped.error.label_key, 'password_not_saved');
			password.change_value = async () => refused();
			const failed = await save_password(password, strong);
			assert.isFalse(failed.ok);
			assert.strictEqual(failed.error.code, CLIENT_ERROR.REFUSED);
			password.change_value = async () => stored_answer();
			assert.isTrue((await save_password(password, strong)).ok);
		});

		it('save_active_style answers false when the server refused the preference', async () => {
			const style = get_active_style();
			const preferences = page_globals.ui_preferences;
			try {
				await with_wire({ save: failure }, async (sent) => {
					const saved = await save_active_style(style);
					assert.strictEqual(of_action(sent, 'save').length, 1);
					assert.isFalse(saved, 'refused is not saved');
				});
			} finally {
				page_globals.ui_preferences = preferences;
			}
		});
	});

	describe('service_autocomplete (P2-27: envelopes, never a cached non-answer)', () => {
		const fake_service = (fields) =>
			Object.assign(Object.create(service_autocomplete.prototype), fields);

		it('no client engine answers client.refused (was {result:false}, read as success)', async () => {
			// an own undefined shadows the prototype engine: this service has none
			const service = fake_service({
				search_engine: 'dedalo',
				dedalo_engine: undefined,
				ar_search_section_tipo: ['test3'],
			});
			const answer = await service.autocomplete_search();
			assert.strictEqual(request_failed(answer), true);
			assert_refused(answer, 'no_search_engine');
		});

		it('no search section answers client.refused', async () => {
			const original_alert = window.alert;
			window.alert = () => {};
			try {
				const service = fake_service({ search_engine: 'dedalo', ar_search_section_tipo: [] });
				const answer = await service.autocomplete_search();
				assert.strictEqual(request_failed(answer), true);
				assert_refused(answer, 'no_search_section');
			} finally {
				window.alert = original_alert;
			}
		});

		it('an empty query answers a SKIP, and the skip is never cached', async () => {
			const service = fake_service({
				search_engine: 'dedalo',
				ar_search_section_tipo: ['test3'],
				ar_filter_by_list: [],
				rqo_search: { sqo: {} },
				search_cache: new Map(),
				_search_seq: 1,
				datalist: document.createElement('ul'),
			});
			service.rebuild_search_query_object = async () => null;

			const answer = await service.autocomplete_search();
			assert_skipped(answer, 'empty_query');

			await execute_search_render(service, {
				q: 'local_doors_q',
				my_seq: 1,
				search_input: document.createElement('input'),
			});
			assert.isFalse(
				service.search_cache.has('local_doors_q'),
				'nothing a server did not answer is cached',
			);
		});
	});
	describe('a static asset is not an API answer (P2-26 review)', () => {
		it('get_json_langs reads lang.json (a bare array) with no api_error published', async () => {
			// red under P2-26 through data_manager: the bare array is no envelope,
			// so it became client.bad_response, a toast and a null language list
			const published = [];
			const token = event_manager.subscribe('api_error', (error) => published.push(error));
			const kept = window.json_langs;
			try {
				window.json_langs = undefined;
				const langs = await get_json_langs();
				assert.isArray(langs);
				assert.isAbove(langs.length, 0);
				assert.isString(langs[0].dd_lang);
				assert.deepEqual(published, []);
			} finally {
				event_manager.unsubscribe(token);
				if (kept !== undefined) window.json_langs = kept;
			}
		});

		it('a stalled lang.json read is bounded: it resolves null and the next call re-fetches', async function () {
			this.timeout(JSON_LANGS_TIMEOUT_MS + 5000);
			// red without the bound: the stalled promise is the in-flight singleton,
			// never settles, and every later caller joins it
			const kept_fetch = window.fetch;
			const kept = window.json_langs;
			let calls = 0;
			window.fetch = (_url, options) => {
				calls++;
				return new Promise((_resolve, reject) => {
					options?.signal?.addEventListener('abort', () => reject(options.signal.reason));
				});
			};
			try {
				window.json_langs = undefined;
				const started = Date.now();
				assert.isNull(await get_json_langs());
				assert.isAtMost(Date.now() - started, JSON_LANGS_TIMEOUT_MS + 2000);
				window.fetch = kept_fetch;
				const langs = await get_json_langs();
				assert.isArray(langs, 'the singleton was released: a fresh read');
				assert.strictEqual(calls, 1);
			} finally {
				window.fetch = kept_fetch;
				if (kept !== undefined) window.json_langs = kept;
			}
		});
	});
});

// @license-end

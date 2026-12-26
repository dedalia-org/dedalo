// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, before, after, beforeEach, afterEach, assert, page_globals */
/*eslint no-undef: "error"*/

/**
 * TEST_COMPONENT_LANG_SWITCH
 * Switching the language of a live editor (RC Phase C re-audit RCZ-063): one
 * language's text is never written over another's.
 *
 * Drives the tools' own selectors over a REAL component_text_area (test17, its real
 * editor) against the REAL server, on a record this suite creates and deletes with a
 * different text per language. The only intervention is the one the failure needs: a
 * component read is held back or refused on its way. What is asserted is what the
 * server holds afterwards, per language.
 */

import { ApiError, request_failed, response_data } from '../../../core/common/js/api_error.js';
import { data_manager } from '../../../core/common/js/data_manager.js';
import { get_instance } from '../../../core/common/js/instances.js';
import {
	component_common,
	has_pending_edit,
	switch_component_lang,
} from '../../../core/component_common/js/component_common.js';
import {
	change_component_lang,
	update_target_lock,
} from '../../../tools/tool_lang/js/render_tool_lang.js';
import { change_component_lang as tc_change_component_lang } from '../../../tools/tool_tc/js/render_tool_tc.js';
import { render_text_process_options } from '../../../tools/tool_tr_print/js/render_tool_tr_print.js';
import { tool_tr_print } from '../../../tools/tool_tr_print/js/tool_tr_print.js';
import { render_transcription_options } from '../../../tools/tool_transcription/js/render_tool_transcription.js';

const section_tipo = 'test3';
const tipo = 'test17';
const LANG_A = 'lg-spa';
const LANG_B = 'lg-eng';
const LANG_C = 'lg-cat';
const TEXT = { [LANG_A]: '<p>texto original</p>', [LANG_B]: '<p>english text</p>' };

const original_request = data_manager.request;

const api = async (body) => {
	const api_response = await original_request.call(data_manager, { body });
	if (request_failed(api_response)) {
		throw new Error(`lang switch: ${body.action} refused: ${api_response.error.code}`);
	}
	return response_data(api_response);
};

const section_source = (section_id = null) => ({
	typo: 'source',
	type: 'section',
	model: 'section',
	tipo: section_tipo,
	section_tipo: section_tipo,
	section_id: section_id,
	mode: 'edit',
	lang: page_globals?.dedalo_data_lang ?? LANG_B,
});

const wait_for = async (check, what) => {
	const until = Date.now() + 10000;
	while (Date.now() < until) {
		const found = check();
		if (found) {
			return found;
		}
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error(`timed out waiting for ${what}`);
};

describe('COMPONENT LANGUAGE SWITCH (test17)', function () {
	this.timeout(45000);

	let section_id = null;
	let host = null;
	let component = null;
	let opened = [];
	// the component reads on their way: (lang) => Promise, awaited before the request leaves
	let on_read = null;

	const build_component = async (lang) => {
		const instance = await get_instance({
			model: 'component_text_area',
			tipo: tipo,
			section_tipo: section_tipo,
			section_id: section_id,
			mode: 'edit',
			view: 'default',
			lang: lang,
			id_variant: `lang_switch_${Math.random()}`,
		});
		opened.push(instance);
		await instance.build(true);
		return instance;
	};

	// what the server holds in one language
	const stored = async (lang) => {
		const reader = await build_component(lang);
		return (reader.data.entries || []).map((el) => el.value).join('');
	};

	const editor_of = () => wait_for(() => component.text_editor?.[0]?.editor, 'the editor');

	const shown = async () => (await editor_of()).getData();

	// the archivist types: the editor's own change path (debounced hand-over)
	const type_text = async (text) => {
		const editor = await editor_of();
		editor.model.change((writer) => {
			writer.insertText(
				text,
				writer.createPositionAt(editor.model.document.getRoot().getChild(0), 'end'),
			);
		});
	};

	// save whatever the component holds, as the page does when the user leaves a field
	const save_pending = () => component_common.prototype.settle.call(component);

	before(async () => {
		section_id = Number(await api({ action: 'create', source: section_source() }));
		assert.ok(section_id > 0, 'a fresh scratch record was created');
	});

	after(async () => {
		if (section_id > 0) {
			await api({
				action: 'delete',
				source: Object.assign(section_source(section_id), { delete_mode: 'delete_record' }),
			});
		}
	});

	beforeEach(async () => {
		on_read = null;
		opened = [];
		host = document.createElement('div');
		document.getElementById('content').appendChild(host);

		for (const [lang, value] of Object.entries(TEXT)) {
			const writer = await build_component(lang);
			await writer.change_value({
				changed_data: [
					Object.freeze({
						action: 'update',
						id: 1,
						key: 0,
						value: { id: 1, lang: lang, value: value },
					}),
				],
				refresh: false,
			});
			assert.equal(await stored(lang), value, `the ${lang} text is stored`);
		}

		data_manager.request = async (options) => {
			const source = options.body?.source;
			if (on_read && options.body?.action === 'read' && source?.tipo === tipo && source?.lang) {
				const refusal = await on_read(source.lang);
				if (refusal) {
					return { ok: false, error: refusal };
				}
			}
			return original_request.call(data_manager, options);
		};

		component = await build_component(LANG_A);
		component.auto_init_editor = true;
		host.appendChild(await component.render());
		assert.include(await shown(), 'texto original', 'the editor opens in the first language');
	});

	afterEach(async () => {
		data_manager.request = original_request;
		for (const instance of opened.reverse()) {
			await instance.destroy(true, true, true).catch(() => {});
		}
		host.remove();
	});

	const refused = () =>
		new ApiError({ code: 'internal.unexpected', status: 500, message: 'refused by the test' });

	// the transcription tool's header, over the live component
	const transcription_selector = async () => {
		const fragment = await render_transcription_options({
			source_lang: component.lang,
			transcription_component: component,
			relation_list: { context: [], data: [] },
			get_tool_label: () => null,
			get_user_tools: async () => [],
			assign_speakers: async () => null,
		});
		host.appendChild(fragment);
		const select = host.querySelector('.lang_selector select');
		for (const lang of [LANG_A, LANG_B, LANG_C]) {
			if (![...select.options].some((option) => option.value === lang)) {
				select.add(new Option(lang, lang));
			}
		}
		select.value = component.lang;
		return (lang) => {
			select.value = lang;
			select.dispatchEvent(new Event('change'));
			return select;
		};
	};

	const switch_ended = () =>
		wait_for(() => !component.lang_switch && component.status === 'rendered', 'the switch to end');

	it('the new language loads: its text is edited and saved, the other one is untouched', async () => {
		const pick = await transcription_selector();
		pick(LANG_B);
		await switch_ended();
		assert.include(await shown(), 'english text');
		await type_text(' EDITED');
		assert.isTrue(await save_pending());
		assert.include(await stored(LANG_B), 'english text EDITED');
		assert.equal(await stored(LANG_A), TEXT[LANG_A]);
	});

	it('a second pick while the first language loads: the editor ends in the language picked last', async () => {
		const pick = await transcription_selector();
		let release = null;
		const held = new Promise((resolve) => {
			release = resolve;
		});
		on_read = (lang) => (lang === LANG_C ? held : null);

		pick(LANG_C); // by mistake: its read is on its way
		await wait_for(() => component.status === 'building', 'the first read');
		const select = pick(LANG_B);
		await new Promise((resolve) => setTimeout(resolve, 50));
		release();
		await switch_ended();

		assert.equal(component.lang, LANG_B);
		assert.equal(select.value, LANG_B, 'the selector names the language shown');
		assert.include(await shown(), 'english text', 'and that is the text in the editor');
		await type_text(' EDITED');
		assert.isTrue(await save_pending());
		assert.include(await stored(LANG_B), 'english text EDITED');
		assert.equal(await stored(LANG_A), TEXT[LANG_A]);
	});

	it('the new language does not load: the previous one stays, editable, and is the one saved', async () => {
		const pick = await transcription_selector();
		on_read = (lang) => (lang === LANG_B ? refused() : null);

		const select = pick(LANG_B);
		await switch_ended();

		assert.equal(component.lang, LANG_A, 'the component is still in the language it shows');
		assert.equal(select.value, LANG_A, 'and so does the selector say');
		assert.isNotTrue(component.node.inert, 'the editor takes input again');
		assert.include(await shown(), 'texto original');
		await type_text(' CORREGIDO');
		assert.isTrue(await save_pending());
		on_read = null;
		assert.equal(await stored(LANG_B), TEXT[LANG_B], 'the other language was not overwritten');
		assert.include(await stored(LANG_A), 'texto original CORREGIDO');

		// the selector is not dead
		pick(LANG_B);
		await switch_ended();
		assert.include(await shown(), 'english text');
	});

	it('a text typed just before the switch is saved, in its own language', async () => {
		const pick = await transcription_selector();
		await type_text(' ULTIMA');
		pick(LANG_B);
		await switch_ended();
		assert.include(await stored(LANG_A), 'texto original ULTIMA', 'nothing typed is lost');
		assert.equal(await stored(LANG_B), TEXT[LANG_B]);
		assert.include(await shown(), 'english text');
	});

	it('an edit that cannot be saved refuses the switch: it stays on screen, in its language', async () => {
		const pick = await transcription_selector();
		const passing = data_manager.request;
		data_manager.request = async (options) =>
			options.body?.action === 'save' ? { ok: false, error: refused() } : passing(options);
		await type_text(' PENDIENTE');
		const select = pick(LANG_B);
		await switch_ended();
		assert.equal(component.lang, LANG_A);
		assert.equal(select.value, LANG_A);
		assert.include(await shown(), 'PENDIENTE', 'the unsaved text is still there');

		// the server takes it again: the edit lands in its own language
		data_manager.request = passing;
		assert.isTrue(await save_pending());
		assert.include(await stored(LANG_A), 'PENDIENTE');
		assert.equal(await stored(LANG_B), TEXT[LANG_B]);
	});

	it('no input is taken while the new language loads', async () => {
		let release = null;
		const held = new Promise((resolve) => {
			release = resolve;
		});
		on_read = () => held;
		const switching = switch_component_lang(component, LANG_B);
		await wait_for(() => component.status === 'building', 'the read');
		assert.isTrue(component.node.inert);
		release();
		assert.isTrue(await switching);
		assert.isNotTrue(component.node.inert);
	});

	it('tool_lang: a target language that does not load puts the read-only rule back too', async () => {
		component.show_interface.read_only = false;
		on_read = () => refused();
		// the source language as target would be read-only
		const switched = await change_component_lang({
			self: { main_element: { lang: LANG_B } },
			component: component,
			lang: LANG_B,
		});
		assert.isFalse(switched);
		assert.equal(component.lang, LANG_A);
		assert.isFalse(component.show_interface.read_only, 'the language shown is editable');
	});

	it('tool_lang: the target lock follows the language the source shows (RDA-337)', async () => {
		const source = await build_component(LANG_B);
		source.show_interface.read_only = true;
		host.appendChild(await source.render());
		const self = { main_element: source, target_component: component };
		component.show_interface.read_only = false;
		await update_target_lock(self);
		assert.isFalse(component.show_interface.read_only, 'two languages: editable');

		// what was typed is kept when the source comes to show the target's language
		await type_text(' escrito');
		assert.isTrue(await switch_component_lang(source, LANG_A));
		await update_target_lock(self);
		assert.isTrue(component.show_interface.read_only, 'one language on both panels: locked');
		assert.include(await stored(LANG_A), 'escrito');

		assert.isTrue(await switch_component_lang(source, LANG_B));
		await update_target_lock(self);
		assert.isFalse(component.show_interface.read_only, 'the source moved away: open again');
	});

	it('what the owner set on show_interface survives a refresh, and can be undone', async () => {
		component.show_interface.read_only = true;
		component.show_interface.tools = false;
		for (const round of [1, 2]) {
			await component.refresh();
			assert.isTrue(component.show_interface.read_only, `refresh ${round}: still locked`);
			assert.isFalse(component.show_interface.tools, `refresh ${round}: still without tools`);
		}
		component.show_interface.read_only = false;
		await component.refresh();
		assert.isFalse(component.show_interface.read_only, 'opened by its owner: stays open');
		assert.isTrue(component.show_interface.save_animation, 'an untouched flag follows the context');
	});

	it('tool_tc: the preview says the language it shows, loaded or not', async () => {
		on_read = (lang) => (lang === LANG_B ? refused() : null);
		const pick = () => tc_change_component_lang({ self: {}, component: component, lang: LANG_B });
		assert.isFalse(await pick());
		assert.equal(component.lang, LANG_A);
		assert.isFalse(component.node.classList.contains('loading'));
		assert.include(component.data.entries[0].value, 'texto original');
		on_read = null;
		assert.isTrue(await pick());
		assert.equal(component.lang, LANG_B);
		assert.include(component.data.entries[0].value, 'english text');
	});

	it('tool_tr_print: the selector, the tool and the printed text name one language, loaded or not', async () => {
		const tool = Object.assign(new tool_tr_print(), {
			lang: LANG_A,
			transcription_component: component,
			get_tool_label: () => null,
		});
		tool.sync_raw_data();
		const content_data = document.createElement('div');
		content_data.right_container_text = document.createElement('div');
		content_data.right_container_text.innerHTML = 'printed before';
		host.append(content_data, render_text_process_options(tool, content_data));
		const select = host.querySelector('.lang_container select');
		if (![...select.options].some((option) => option.value === LANG_B)) {
			select.add(new Option(LANG_B, LANG_B));
		}
		const pick = async () => {
			select.value = LANG_B;
			select.dispatchEvent(new Event('change'));
			await wait_for(
				() => content_data.right_container_text.classList.contains('loading'),
				'the switch to start',
			);
			await wait_for(
				() => !content_data.right_container_text.classList.contains('loading'),
				'the switch to end',
			);
		};

		on_read = (lang) => (lang === LANG_B ? refused() : null);
		await pick();
		assert.deepEqual([select.value, tool.lang, component.lang], [LANG_A, LANG_A, LANG_A]);
		assert.include(content_data.right_container_text.textContent, 'printed before');

		on_read = null;
		await pick();
		assert.deepEqual([select.value, tool.lang, component.lang], [LANG_B, LANG_B, LANG_B]);
		assert.include(content_data.right_container_text.textContent, 'english text');
	});

	// RCZ-244 class: "saved" is the server's word, for the text editor too
	it("the editor's own save: refused, the text stays unsaved and the next save sends it", async () => {
		await type_text(' PENDIENTE');
		const editor = component.text_editor[0];
		await wait_for(() => editor.is_dirty === true, 'the typing to be taken');
		const passing = data_manager.request;
		data_manager.request = async (options) =>
			options.body?.action === 'save' ? { ok: false, error: refused() } : passing(options);
		assert.isFalse(await editor.save());
		assert.isTrue(editor.is_dirty);
		assert.isTrue(has_pending_edit(component), 'still counted as unsaved');
		data_manager.request = passing;
		assert.isTrue(await editor.save());
		assert.isFalse(editor.is_dirty);
		assert.isFalse(has_pending_edit(component));
		assert.include(await stored(LANG_A), 'PENDIENTE');
	});

	it('the observed "original language" (change_lang) goes through the same door', async () => {
		on_read = (lang) => (lang === LANG_B ? refused() : null);
		assert.isFalse(await component.change_lang(LANG_B));
		assert.equal(component.lang, LANG_A);
		on_read = null;
		assert.isTrue(await component.change_lang(LANG_B));
		assert.include(await shown(), 'english text');
	});
});

// @license-end

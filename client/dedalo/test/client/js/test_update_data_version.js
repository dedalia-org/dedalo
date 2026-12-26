// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, afterEach, assert, get_label, page_globals */
/*eslint no-undef: "error"*/

/**
 * TEST_UPDATE_DATA_VERSION
 * The Update-data panel never says "updated" about a database it cannot update
 * (T2 D08-b, WC-2026-11-19-data-version-unreachable).
 *
 * A Dédalo v6 database matches no update rung, so the server's value has
 * `update_version: null` — which the panel used to read as "nothing to do" and
 * render as "Data format is updated: 6.9.1". The server now adds `notice` to
 * that value; the panel must show it as an error, mark the widget card as
 * danger, and NOT print the "updated" sentence. Control: the same value without
 * `notice` is the genuine up-to-date state and keeps its bytes.
 *
 * Backend-free: the server's value shape is set on the instance; no get_value
 * round-trip. The widget card (the grandparent of the widget node, the element
 * set_widget_label_style paints) is built here.
 */

import { build_form } from '../../../core/area_maintenance/js/render_area_maintenance.js';
import { update_data_version } from '../../../core/area_maintenance/widgets/update_data_version/js/update_data_version.js';
import { ApiError } from '../../../core/common/js/api_error.js';
import { data_manager } from '../../../core/common/js/data_manager.js';
import { widget_common } from '../../../core/widgets/widget_common/js/widget_common.js';

// DOM container
const container = document.getElementById('content');

const NOTICE =
	'Not updated: the database is on data version 6.9.1, a Dédalo v6 database: this engine (7.0.0) has no update that starts from it';

/** The facts of that sentence (boot_state.ts dataVersionAdviceFacts). */
const NOTICE_DATA = {
	code: 'data_version_unreachable',
	installed: '6.9.1',
	engine: '7.0.0',
	installed_major: '6',
	engine_major: '7',
	doc: 'docs/install/migrating_from_v6.md',
};

/** Run `fn` with one label swapped in the served dictionary (restored after). */
const with_label = async (key, text, fn) => {
	const had = Object.hasOwn(get_label, key);
	const before = get_label[key];
	if (text === undefined) {
		delete get_label[key];
	} else {
		get_label[key] = text;
	}
	try {
		return await fn();
	} finally {
		if (had) {
			get_label[key] = before;
		} else {
			delete get_label[key];
		}
	}
};

/** The server's panel value when no rung matches (updateDataVersionPanel). */
const no_rung_value = (extra) => {
	return {
		update_version: null,
		current_version_in_db: [6, 9, 1],
		dedalo_version: [7, 0, 0],
		updates: null,
		...extra,
	};
};

/**
 * Render the panel's content inside a widget card:
 * card > body > widget node > content_data.
 */
const render_in_card = async (value) => {
	const card = document.createElement('div');
	const body = document.createElement('div');
	const node = document.createElement('div');
	card.appendChild(body);
	body.appendChild(node);
	container.appendChild(card);

	const self = new update_data_version();
	self.id = 'test_update_data_version';
	self.value = value;
	self.caller = null;
	self.events_tokens = [];
	self.node = node;

	const content_data = await self.list({ render_level: 'content' });
	node.appendChild(content_data);
	// the label style is applied in the next animation frame
	await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

	return { card, content_data };
};

describe('UPDATE_DATA_VERSION WIDGET', function () {
	this.timeout(10000);

	it('a database this engine cannot update: the notice as an error, the card danger, never "updated"', async () => {
		const { card, content_data } = await render_in_card(no_rung_value({ notice: NOTICE }));

		const error = content_data.querySelector('.info_text.error_text');
		assert.ok(error, 'the notice renders as an error text');
		assert.strictEqual(error.textContent, NOTICE, 'the server sentence, verbatim');
		assert.strictEqual(content_data.querySelector('.success_text'), null, 'no success text at all');
		assert.notInclude(
			content_data.textContent,
			'Data format is updated',
			'the panel must not say the data format is updated',
		);
		assert.isTrue(card.classList.contains('danger'), 'the widget card is marked danger');
		// the way out of the session stays
		assert.ok(content_data.querySelector('button.quit_button'), 'the Quit button renders');

		card.remove();
	});

	it('the notice is worded from the label catalog, in the reader language, with the server facts in its placeholders', async () => {
		// The served dictionary carries the key (labels_tripwire: defined in the master).
		assert.isString(get_label.update_data_notice_unreachable, 'the label is served');
		for (const slot of ['installed', 'engine', 'installed_major', 'engine_major', 'doc']) {
			assert.include(get_label.update_data_notice_unreachable, `\${${slot}}`, slot);
		}
		// A translated catalog entry: the panel prints THAT sentence, never the
		// server's English one, with every placeholder filled.
		const translated =
			'Sin actualizar: datos ${installed} (Dédalo v${installed_major}); este motor es ${engine} (v${engine_major}). Ver ${doc}';
		await with_label('update_data_notice_unreachable', translated, async () => {
			const { card, content_data } = await render_in_card(
				no_rung_value({ notice: NOTICE, notice_data: NOTICE_DATA }),
			);
			const error = content_data.querySelector('.info_text.error_text');
			assert.strictEqual(
				error.textContent,
				'Sin actualizar: datos 6.9.1 (Dédalo v6); este motor es 7.0.0 (v7). Ver docs/install/migrating_from_v6.md',
			);
			assert.isTrue(card.classList.contains('danger'), 'still danger');
			card.remove();
		});
	});

	it('no label for the notice (an older dictionary): the server sentence, verbatim', async () => {
		await with_label('update_data_notice_unreachable', undefined, async () => {
			const { card, content_data } = await render_in_card(
				no_rung_value({ notice: NOTICE, notice_data: NOTICE_DATA }),
			);
			assert.strictEqual(content_data.querySelector('.info_text.error_text').textContent, NOTICE);
			card.remove();
		});
	});

	it('facts without a sentence are no notice (the server sends both or neither)', async () => {
		const { card, content_data } = await render_in_card(
			no_rung_value({ notice_data: NOTICE_DATA }),
		);
		assert.ok(content_data.querySelector('.info_text.success_text'), 'the success text renders');
		card.remove();
	});

	it('control — no notice: the genuine up-to-date state keeps its sentence and is not danger', async () => {
		const value = no_rung_value({});
		value.current_version_in_db = [7, 0, 0];
		const { card, content_data } = await render_in_card(value);

		const success = content_data.querySelector('.info_text.success_text');
		assert.ok(success, 'the success text renders');
		// the served catalog sentence (whatever the reader's language), its version filled
		assert.strictEqual(
			success.textContent,
			get_label.update_data_format_updated.replace('${version}', '7.0.0'),
		);
		assert.include(success.textContent, '7.0.0');
		assert.notInclude(success.textContent, '${');
		assert.strictEqual(content_data.querySelector('.error_text'), null, 'no error text');
		assert.isFalse(card.classList.contains('danger'), 'the widget card is not danger');

		card.remove();
	});

	// The panel's own sentences come from the label catalog (owner ruling
	// 2026-11-20, follow-up 6): a swapped catalog entry is what prints.
	it('the three panel strings are served labels, with their placeholders', () => {
		assert.isString(get_label.update_data_format_updated, 'update_data_format_updated is served');
		assert.include(get_label.update_data_format_updated, '${version}');
		assert.isString(get_label.update_data_pending, 'update_data_pending is served');
		assert.include(get_label.update_data_pending, '${from}');
		assert.include(get_label.update_data_pending, '${to}');
		assert.isString(get_label.quit, 'quit is served');
	});

	it('up to date: the sentence and the Quit button print the catalog entries', async () => {
		const value = no_rung_value({});
		value.current_version_in_db = [7, 0, 0];
		await with_label(
			'update_data_format_updated',
			'Formato de datos al día (${version})',
			async () => {
				await with_label('quit', 'Salir de aquí', async () => {
					const { card, content_data } = await render_in_card(value);
					assert.strictEqual(
						content_data.querySelector('.info_text.success_text').textContent,
						'Formato de datos al día (7.0.0)',
					);
					assert.strictEqual(
						content_data.querySelector('button.quit_button').textContent,
						'Salir de aquí',
					);
					assert.notInclude(content_data.textContent, 'Data format is updated');
					assert.notInclude(content_data.textContent, 'Quit');
					card.remove();
				});
			},
		);
	});

	it('an update is pending: the from → to sentence prints the catalog entry, both versions filled', async () => {
		const value = {
			update_version: [7, 0, 1],
			current_version_in_db: [7, 0, 0],
			dedalo_version: [7, 0, 1],
			updates: {},
		};
		await with_label('update_data_pending', 'Pendiente: de ${from} a ${to}', async () => {
			const { card, content_data } = await render_in_card(value);
			const info = content_data.querySelector('.info_text.error_text');
			assert.ok(info, 'the pending sentence renders as an error text');
			assert.strictEqual(info.textContent, 'Pendiente: de 7.0.0 a 7.0.1');
			assert.notInclude(content_data.textContent, 'To update data version');
			assert.isTrue(card.classList.contains('danger'), 'a pending update marks the card danger');
			card.remove();
		});
		// CONTROL: the served entry (no swap) — the same two versions, in the catalog's sentence.
		const { card, content_data } = await render_in_card(value);
		const info = content_data.querySelector('.info_text.error_text');
		assert.include(info.textContent, '7.0.0');
		assert.include(info.textContent, '7.0.1');
		assert.notInclude(info.textContent, '${');
		card.remove();
	});

	// The root-only warning and the empty-selection confirm come from the label
	// catalog too (owner ruling LP-Q7, 2026-11-27): no English literal in the renderer.
	describe('root-only warning and empty-selection confirm (owner ruling LP-Q7)', () => {
		const pending_value = () => {
			return {
				update_version: [7, 0, 1],
				current_version_in_db: [7, 0, 0],
				dedalo_version: [7, 0, 1],
				updates: {},
			};
		};

		/** Run `fn` with page_globals keys set (restored after). */
		const with_globals = async (values, fn) => {
			const before = {};
			for (const key of Object.keys(values)) {
				before[key] = { had: Object.hasOwn(page_globals, key), value: page_globals[key] };
				page_globals[key] = values[key];
			}
			try {
				return await fn();
			} finally {
				for (const key of Object.keys(values)) {
					if (before[key].had) {
						page_globals[key] = before[key].value;
					} else {
						delete page_globals[key];
					}
				}
			}
		};

		it('both sentences are served labels, whole (no placeholder, no concatenation)', () => {
			assert.isString(get_label.update_data_root_only, 'update_data_root_only is served');
			assert.isString(
				get_label.update_data_empty_selection_continue,
				'update_data_empty_selection_continue is served',
			);
			assert.notInclude(get_label.update_data_root_only, '${');
			assert.notInclude(get_label.update_data_empty_selection_continue, '${');
		});

		it('not root: the warning prints the catalog entry', async () => {
			// who is refused is the server's answer (value.capabilities), not a page flag
			await with_globals({ is_root: true, maintenance_mode: true }, async () => {
				await with_label('update_data_root_only', 'Solo root puede hacer esto', async () => {
					const { card, content_data } = await render_in_card({
						...pending_value(),
						capabilities: { update_data_version: false },
					});
					const warning = content_data.querySelector('.body_response .warning');
					assert.ok(warning, 'the warning renders');
					assert.strictEqual(warning.textContent, 'Solo root puede hacer esto');
					assert.notInclude(content_data.textContent, 'Only root user');
					card.remove();
				});
			});
		});

		it('empty selection: the confirm asks the catalog sentence, whole', async () => {
			const original_confirm = window.confirm;
			const asked = [];
			window.confirm = (message) => {
				asked.push(message);
				return false; // refused: nothing is sent
			};
			try {
				await with_globals({ maintenance_mode: true }, async () => {
					await with_label(
						'update_data_empty_selection_continue',
						'Selección vacía. ¿Seguir?',
						async () => {
							let on_submit = null;
							const card = document.createElement('div');
							container.appendChild(card);
							const self = new update_data_version();
							self.id = 'test_update_data_version_empty';
							self.value = pending_value();
							self.events_tokens = [];
							self.node = card;
							self.caller = {
								init_form: (options) => {
									on_submit = options.on_submit;
								},
							};
							const content_data = await self.list({ render_level: 'content' });
							card.appendChild(content_data);
							assert.isFunction(on_submit, 'the form is offered to root in maintenance mode');
							on_submit();
							assert.deepEqual(asked, ['Selección vacía. ¿Seguir?']);
							assert.notInclude(asked[0], '. Continue?');
							card.remove();
						},
					);
				});
			} finally {
				window.confirm = original_confirm;
			}
		});
	});

	it('an empty notice is no notice (the key is a sentence or absent)', async () => {
		const value = no_rung_value({ notice: '' });
		const { card, content_data } = await render_in_card(value);

		assert.ok(content_data.querySelector('.info_text.success_text'), 'the success text renders');
		assert.strictEqual(content_data.querySelector('.error_text'), null, 'no error text');

		card.remove();
	});
});

/**
 * EVERY MAINTENANCE PANEL: what the server refused is said in the panel.
 * Two shared doors: widget_common's render/load (a value that was never read:
 * RDA-1119, RDA-1181, RDA-1269) and render_run_failure (a job that was refused:
 * RDA-953). Backend-free: get_value and data_manager.request are replaced.
 */
describe('MAINTENANCE PANELS: a refused read or run is said in the panel', () => {
	const native = {
		request: data_manager.request,
		get_local: data_manager.get_local_db_data,
		request_stream: data_manager.request_stream,
	};
	const refusal = (message) =>
		new ApiError({ code: 'update.refused', message: message, status: 409 });
	const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
	let self = null;
	let card = null;

	afterEach(async () => {
		data_manager.request = native.request;
		data_manager.request_stream = native.request_stream;
		data_manager.get_local_db_data = native.get_local;
		if (self?.status !== 'destroyed') await self?.destroy(true, true, true);
		card?.remove();
		self = null;
	});

	/** Mount one widget as the area does: init, build, render with no value yet. */
	const mount = async (id, value, extra = {}) => {
		data_manager.get_local_db_data = async () => null;
		const module = await import(`../../../core/area_maintenance/widgets/${id}/js/${id}.js`);
		self = new module[id]();
		await self.init({
			id: `test_read_${id}`,
			section_tipo: 'dd88',
			section_id: null,
			lang: page_globals.dedalo_application_lang,
			mode: 'list',
			model: 'widget',
			name: id,
			value: value,
			caller: { init_form: build_form, caller: null },
		});
		self.name = id;
		Object.assign(self, extra);
		await self.build(false);
		card = document.createElement('div');
		const body = document.createElement('div');
		card.appendChild(body);
		container.appendChild(card);
		body.appendChild(await self.render());
		return card;
	};

	/** A get_value that refuses `times` reads, then serves `value`. */
	const refuses = (times, value) => {
		const reads = { count: 0 };
		return {
			reads,
			get_value: async function () {
				reads.count++;
				this.read_error = reads.count <= times ? refusal('zz read refused') : null;
				return this.read_error ? null : value;
			},
		};
	};

	for (const id of ['media_control', 'update_data_version', 'register_tools']) {
		it(`${id}: before its value is read the panel draws no control and no state`, async () => {
			await mount(id, null, { get_value: refuses(1).get_value });
			assert.strictEqual(card.querySelectorAll('button, input, form').length, 0);
			assert.strictEqual(card.querySelector('.content_data').textContent, '');
		});

		it(`${id}: a refused read shows its error and Retry, and nothing to submit`, async () => {
			await mount(id, null, { get_value: refuses(1).get_value });
			assert.strictEqual(
				await widget_common.prototype.load.call(self),
				false,
				'a refused read is not "loaded"',
			);
			assert.include(card.textContent, 'zz read refused');
			assert.strictEqual(card.querySelectorAll('form, input').length, 0);
			assert.strictEqual(card.querySelectorAll('button').length, 1, 'only Retry');
			assert.strictEqual(card.querySelector('.spinner'), null);
		});
	}

	it('Retry reads again and draws the content the server then gives', async () => {
		const { reads, get_value } = refuses(1, no_rung_value({ current_version_in_db: [7, 0, 0] }));
		await mount('update_data_version', null, { get_value });
		await widget_common.prototype.load.call(self);
		card.querySelector('.widget_read_failure button').click();
		await settle();
		assert.strictEqual(reads.count, 2);
		assert.strictEqual(card.querySelector('.widget_read_failure'), null);
		assert.include(card.textContent, '7.0.0');
	});

	it('a refused read is read again on the next open; a served one is not', async () => {
		const { reads, get_value } = refuses(1, no_rung_value());
		await mount('update_data_version', null, { get_value });
		assert.strictEqual(await widget_common.prototype.load.call(self), false);
		assert.strictEqual(await widget_common.prototype.load.call(self), true);
		assert.strictEqual(await widget_common.prototype.load.call(self), true);
		assert.strictEqual(reads.count, 2);
	});

	it('register_tools: a refused re-read after a submit keeps the table and its ACTIVE state', async () => {
		const row = (name) => ({ name, version: '1', installed_version: '1', active: false });
		const value = { datalist: [row('zz_tool_a'), row('zz_tool_b')], errors: [] };
		const { get_value } = refuses(1, value);
		await mount('register_tools', value, { get_value });
		const boxes = () =>
			[...card.querySelectorAll('.datalist_container input')].map((n) => n.checked);
		const before = boxes();
		assert.isAbove(before.length, 0, 'control: the table is drawn');
		let sent = null;
		data_manager.request = async ({ body }) => {
			sent = structuredClone(body.options.tools_active);
			return { ok: true, data: [], request_id: 'zz' };
		};
		const native_confirm = window.confirm;
		window.confirm = () => true;
		const submit = async () => {
			card
				.querySelector('form')
				.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
			await settle();
		};
		try {
			await submit();
			const first = sent;
			assert.include(card.textContent, 'zz read refused');
			assert.deepEqual(boxes(), before);
			await submit();
			assert.deepEqual(sent, first, 'a second submit sends the same map, never an empty one');
			assert.deepEqual(Object.keys(sent), ['zz_tool_a', 'zz_tool_b']);
		} finally {
			window.confirm = native_confirm;
		}
	});

	it('check_config: each finding is printed, and the card is red (RDA-936)', async () => {
		const ok_value = {
			db_status: { ok: true, info: '' },
			config_status: { sources: [], errors: [] },
		};
		const finding = 'zz the web server accepts 1 MB, the engine 100 MB';
		await mount('check_config', { ...ok_value, findings: [finding] });
		assert.include(card.textContent, finding);
		await settle(); // the header is painted in the next frame
		assert.ok(card.classList.contains('danger'), 'the header is red');
		await self.destroy(true, true, true);
		card.remove();

		// the lazy read: the lines ride beside the value (area_maintenance.get_value)
		await mount('check_config', ok_value, { read_findings: [finding] });
		assert.include(card.textContent, finding);
		await self.destroy(true, true, true);
		card.remove();

		await mount('check_config', ok_value);
		assert.notInclude(card.textContent, 'Findings');
	});

	it('check_config: a language published against the policy is shown with its rows', async () => {
		await mount('check_config', {
			db_status: { ok: true, info: '' },
			diffusion_langs: {
				applicable: true,
				policy: ['lg-spa'],
				published: ['lg-spa', 'lg-zzz'],
				phantom: ['lg-zzz'],
				phantom_rows: 12,
				complete: true,
				unmarked_tables: 0,
			},
		});
		assert.include(card.textContent, 'lg-zzz (12 rows)');
	});

	/** The one request of a run is refused; no process stream may be opened. */
	const refuse_requests = (message) => {
		const actions = [];
		data_manager.request = async ({ body }) => {
			actions.push(body.source?.action || body.action);
			return { ok: false, error: refusal(message) };
		};
		data_manager.request_stream = async () => {
			throw new Error('a refused run has no stream');
		};
		return actions;
	};

	it('make_backup: the refusal of a backup is printed, the server sentence included', async () => {
		await mount('make_backup', {
			dedalo_db_management: true,
			backup_path: '/zz',
			file_name: 'zz',
			mysql_db: null,
			capabilities: { make_psql_backup: true },
		});
		const actions = refuse_requests('zz pg_dump cannot write its folder');
		const native_confirm = window.confirm;
		window.confirm = () => true;
		try {
			card.querySelector('.button_submit').click();
			await settle();
		} finally {
			window.confirm = native_confirm;
		}
		assert.include(actions, 'make_psql_backup');
		assert.include(
			card.querySelector('.body_response').textContent,
			'zz pg_dump cannot write its folder',
		);
	});

	it('update_data_version: a refused update is printed and opens no stream', async () => {
		let on_submit = null;
		const before = page_globals.maintenance_mode;
		page_globals.maintenance_mode = true;
		try {
			await mount(
				'update_data_version',
				{
					...no_rung_value(),
					update_version: [7, 0, 1],
					updates: {},
					capabilities: { update_data_version: true },
				},
				{ caller: { init_form: (options) => (on_submit = options.on_submit) } },
			);
			refuse_requests('zz no backup is recent enough');
			const native_confirm = window.confirm;
			window.confirm = () => true;
			on_submit();
			window.confirm = native_confirm;
			await settle();
		} finally {
			page_globals.maintenance_mode = before;
		}
		assert.include(
			card.querySelector('.body_response').textContent,
			'zz no backup is recent enough',
		);
		assert.strictEqual(card.querySelector('.process_status_wrap'), null, 'no stream node');
	});

	it('make_backup: the file-list poll ends with the widget (RDA-1123)', async () => {
		const native_set = window.setInterval;
		const native_clear = window.clearInterval;
		const live = new Set();
		window.setInterval = (fn, ms) => {
			const id = native_set(fn, ms);
			live.add(id);
			return id;
		};
		window.clearInterval = (id) => {
			live.delete(id);
			native_clear(id);
		};
		try {
			await mount(
				'make_backup',
				{ dedalo_db_management: true, mysql_db: [{ db_name: 'zz_web' }], capabilities: {} },
				{ get_backup_files: async () => ({ ok: true, data: [] }) },
			);
			const toggles = card.querySelectorAll('.backup_toggle_button');
			assert.strictEqual(toggles.length, 2, 'control: both engines have a list');
			for (const toggle of toggles) toggle.click();
			assert.strictEqual(live.size, 2, 'control: both lists poll');
			toggles[0].click();
			assert.strictEqual(live.size, 1, 'a collapsed list stops');
			await self.destroy(true, true, true);
			assert.strictEqual(live.size, 0, 'no poll outlives the widget');
		} finally {
			for (const id of live) native_clear(id);
			window.setInterval = native_set;
			window.clearInterval = native_clear;
		}
	});
});

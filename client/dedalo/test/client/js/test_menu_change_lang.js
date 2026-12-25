// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert, page_globals */
/*eslint no-undef: "error"*/

/**
 * MENU LANGUAGE SELECTORS — the data-language options and the refusal path
 * (T2 rulings re-review item 2; WC-2026-11-22-change-lang-declared-data-lang).
 *
 * 1. The DATA-language selector offers EXACTLY the server's `dedalo_data_langs`
 *    (the set change_lang accepts: the installation's data languages, never the
 *    lg-nolan storage slot). Before, it was built from the INTERFACE languages —
 *    on the suite installation a different set (8 interface vs 12 data
 *    languages), so it hid data languages the server accepts.
 * 2. change_lang does NOT reload the page when the server REFUSES (ok:false):
 *    the refusal is published as 'api_error' (the error policy renders it) and a
 *    reload would wipe it before anyone read it. A stored change still reloads.
 * 3. A REFUSED change publishes NO 'change_lang' event (sections drop their
 *    caches on it — nothing is stale after a refusal) and sets the selector
 *    back to the session's value; a stored change publishes it once (T2 chain
 *    review).
 *
 * Against the SUITE server (real page_globals, real change_lang). Nothing is
 * stored: the refused value is refused, the accepted one is the session's
 * current data language (a no-op write).
 */

import { event_manager } from '../../../core/common/js/event_manager.js';
import { register_unsaved_instance, reset_unsaved_data } from '../../../core/common/js/events.js';
import { get_instance } from '../../../core/common/js/instances.js';
import { login } from '../../../core/login/js/login.js';
import { menu } from '../../../core/menu/js/menu.js';
import { change_lang, data_lang_options } from '../../../core/menu/js/view_default_edit_menu.js';

describe('menu language selectors (re-review item 2)', function () {
	this.timeout(20000);

	it('the data-language selector offers exactly page_globals.dedalo_data_langs', function () {
		const served = page_globals.dedalo_data_langs;
		assert.isArray(served, 'the server serves dedalo_data_langs');
		assert.isAbove(served.length, 0);
		const options = data_lang_options(page_globals, 'data');
		assert.deepEqual(
			options.map((item) => item.value),
			served.map((item) => item.value),
		);
		assert.deepEqual(
			options.map((item) => item.label),
			served.map((item) => 'data: ' + item.label),
		);
		assert.notInclude(
			options.map((item) => item.value),
			'lg-nolan',
			'the storage slot is never offered',
		);
		// FLOOR: on the suite installation the two sets DIFFER — so building the data
		// selector from the interface languages is observably wrong here.
		const application = (page_globals.dedalo_application_langs || []).map((item) => item.value);
		const data_only = served
			.map((item) => item.value)
			.filter((value) => !application.includes(value));
		assert.isAbove(data_only.length, 0, 'a data language that is not an interface language');
	});

	it('a REFUSED change does not reload; the refusal is published', async function () {
		const published = [];
		const token = event_manager.subscribe('api_error', (api_error) => published.push(api_error));
		let reloads = 0;
		try {
			const stored = await change_lang({
				lang_type: 'dedalo_data_lang',
				lang_value: 'lg-zzzq', // grammar-valid, not a data language of the installation
				self: { change_lang: menu.prototype.change_lang },
				reload: () => {
					reloads++;
				},
			});
			assert.strictEqual(stored, false);
		} finally {
			event_manager.unsubscribe(token);
		}
		assert.strictEqual(reloads, 0, 'no reload on ok:false');
		assert.include(
			published.map((api_error) => api_error.code),
			'request.invalid_options',
		);
		const main = document.getElementById('main');
		if (main) {
			assert.isFalse(main.classList.contains('loading'), 'loading state cleared');
		}
	});

	// one refused change_lang call, observed by both tests below
	const refuse_with_selector = async function () {
		const session_lang = page_globals.dedalo_data_lang;
		const select = document.createElement('select');
		for (const value of [session_lang, 'lg-zzzq']) {
			const option = document.createElement('option');
			option.value = value;
			select.appendChild(option);
		}
		select.value = 'lg-zzzq'; // what the user picked
		const changes = [];
		const token = event_manager.subscribe('change_lang', (lang) => changes.push(lang));
		let stored;
		try {
			stored = await change_lang({
				lang_type: 'dedalo_data_lang',
				lang_value: 'lg-zzzq',
				self: { change_lang: menu.prototype.change_lang },
				select: select,
				reload: () => {},
			});
		} finally {
			event_manager.unsubscribe(token);
		}
		return { stored, changes, select, session_lang };
	};

	it('a REFUSED change publishes no change_lang (no cache is dropped)', async function () {
		const { stored, changes } = await refuse_with_selector();
		assert.strictEqual(stored, false);
		assert.deepEqual(changes, [], 'no cache-drop event for a refused change');
	});

	it('a REFUSED change resets the selector to the session value', async function () {
		const { stored, select, session_lang } = await refuse_with_selector();
		assert.strictEqual(stored, false);
		assert.strictEqual(
			select.value,
			session_lang,
			'the selector shows the language the session holds',
		);
	});

	it('a STORED change publishes change_lang once (control)', async function () {
		const changes = [];
		const token = event_manager.subscribe('change_lang', (lang) => changes.push(lang));
		try {
			const stored = await change_lang({
				lang_type: 'dedalo_data_lang',
				lang_value: page_globals.dedalo_data_lang, // the session's own: a no-op write
				self: { change_lang: menu.prototype.change_lang },
				reload: () => {},
			});
			assert.strictEqual(stored, true);
		} finally {
			event_manager.unsubscribe(token);
		}
		assert.deepEqual(changes, [page_globals.dedalo_data_lang]);
	});

	it('a STORED change reloads (control)', async function () {
		let reloads = 0;
		const stored = await change_lang({
			lang_type: 'dedalo_data_lang',
			lang_value: page_globals.dedalo_data_lang, // the session's own: a no-op write
			self: { change_lang: menu.prototype.change_lang },
			reload: () => {
				reloads++;
			},
		});
		assert.strictEqual(stored, true);
		assert.strictEqual(reloads, 1);
	});

	// PENDING EDITS (RDA-1449, RDA-1483): both doors ask while the session can still
	// store them. The edit is a registration no sweep can save, so the prompt is reached.
	describe('with an edit that could not be saved', () => {
		const with_pending_edit = async (answer, run) => {
			const original_confirm = window.confirm;
			let asked = 0;
			window.confirm = () => {
				asked++;
				return answer;
			};
			register_unsaved_instance({ id: 'zz_pending_edit' });
			try {
				await run();
			} finally {
				window.confirm = original_confirm;
				reset_unsaved_data();
			}
			return asked;
		};

		// prompted: whether the browser's own prompt opens in the reload (and is cancelled)
		const pick_language = async (answer, prompted = false) => {
			const calls = [];
			const select = document.createElement('select');
			for (const value of [page_globals.dedalo_data_lang, 'lg-other']) {
				select.add(new Option(value, value));
			}
			select.value = 'lg-other';
			let stored;
			const asked = await with_pending_edit(answer, async () => {
				stored = await change_lang({
					lang_type: 'dedalo_data_lang',
					lang_value: 'lg-other',
					self: {
						change_lang: async () => {
							calls.push('api');
							return { ok: true, data: true };
						},
					},
					select,
					reload: () => {
						calls.push('reload');
						const unload = new Event('beforeunload', { cancelable: true });
						Object.defineProperty(unload, 'returnValue', { value: prompted ? 'true' : '' });
						window.dispatchEvent(unload);
					},
				});
			});
			return { asked, stored, calls, selected: select.value };
		};

		it('the language: Cancel stores nothing and resets the selector', async () => {
			assert.deepEqual(await pick_language(false), {
				asked: 1,
				stored: false,
				calls: [],
				selected: page_globals.dedalo_data_lang,
			});
		});

		it('the language: OK stores and reloads; a reload that is cancelled gives the page back', async () => {
			const main = document.getElementById('main') || document.createElement('div');
			const own_main = !main.isConnected;
			if (own_main) {
				main.id = 'main';
				document.body.appendChild(main);
			}
			try {
				for (const prompted of [false, true]) {
					const { asked, stored, calls } = await pick_language(true, prompted);
					assert.deepEqual(
						{ asked, stored, calls },
						{ asked: 1, stored: true, calls: ['api', 'reload'] },
					);
					await new Promise((resolve) => setTimeout(resolve, 1200));
					// a slow reload keeps the page closed: an edit made now would be lost
					assert.strictEqual(main.classList.contains('loading'), !prompted);
				}
			} finally {
				main.classList.remove('loading');
				if (own_main) {
					main.remove();
				}
			}
		});

		it('Quit: Cancel keeps the session; OK ends it', async () => {
			const original_quit = login.quit;
			let quits = 0;
			login.quit = async () => {
				quits++;
			};
			const instance = await get_instance({
				model: 'menu',
				lang: page_globals.dedalo_application_lang,
				id_variant: 'quit_pending_edit',
			});
			Object.assign(instance, {
				data: { username: 'zz', tree_datalist: [] },
				context: {},
				status: 'built',
			});
			try {
				const button = (await instance.render()).querySelector('#quit');
				for (const [answer, expected] of [
					[false, 0],
					[true, 1],
				]) {
					const asked = await with_pending_edit(answer, async () => {
						button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
						await new Promise((resolve) => setTimeout(resolve, 50));
					});
					assert.strictEqual(asked, 1, 'asked before the session ends');
					assert.strictEqual(quits, expected);
				}
			} finally {
				login.quit = original_quit;
				await instance.destroy(true, true, true);
			}
		});
	});
});

// @license-end

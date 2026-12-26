/**
 * SHOW_INTERFACE OWNERSHIP CONTRACT — client/dedalo/core/common/js/common.js
 *
 * WHY THIS FILE EXISTS. `set_context_vars(self)` builds `self.show_interface`
 * by merging the component's override over `default_show_interface`. The merge
 * used to keep the override BY REFERENCE and then write the missing default
 * keys straight into it — so the object handed to the instance WAS the
 * `context.properties.show_interface` (or `request_config_object.show.interface`)
 * it came from. Several render paths write flags into `self.show_interface`
 * (`view_indexation_edit_portal.js` forces `button_delete_link_and_record`
 * false; portal/text_area/select do the same for other flags), which silently
 * edited the source config for every later consumer of that same object.
 *
 * WHAT IS PINNED (contract, not implementation):
 *  A. `show_interface` is instance-owned: writing a flag on it does NOT touch
 *     `context.properties.show_interface`.
 *  B. Same for the `request_config_object.show.interface` branch.
 *  C. Filling the missing defaults does NOT add keys to the source object.
 *  D. The override still wins over the default, and every default key is
 *     present on the result (callers rely on `=== true` checks).
 *  E. Two instances built with no override do not share one object.
 *
 * HARNESS. `common.js` is imported REAL; its DOM/network-touching siblings are
 * masked. No DB, no server, no browser.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { join } from 'node:path';
import { isIsolatedGateChild, mirrorIsolatedGate } from '../helpers/isolated_gate.ts';

// ISOLATED GATE (test/helpers/isolated_gate.ts): this file substitutes client
// modules, which are process-global — in the tier's process it only MIRRORS a
// child run of itself; its body below registers in that child alone.
if (!isIsolatedGateChild(import.meta.path)) mirrorIsolatedGate(import.meta.path);
else {
	const CLIENT_COMMON = join(
		import.meta.dir,
		'..',
		'..',
		'client',
		'dedalo',
		'core',
		'common',
		'js',
	);
	const COMMON_PATH = join(CLIENT_COMMON, 'common.js');

	/** A component node as the duplicate warning leaves it. */
	interface WarnedNode {
		warning_wrap: { message: string; link: boolean; remove: () => void } | null;
	}

	/** The flags set_context_vars builds (button_edit_options is the one nested flag the legs read). */
	type ShowInterface = Record<string, unknown> & {
		button_edit_options: { action_mousedown: unknown };
	};
	/** the minimum `self` shape set_context_vars touches */
	interface FakeSelf {
		id: string;
		context: Record<string, unknown>;
		request_config_object: Record<string, unknown> | undefined;
		show_interface?: ShowInterface;
	}
	/** It WRITES `self.show_interface` — the call asserts the field is there afterwards. */
	type SetContextVars = (
		self: FakeSelf,
	) => asserts self is FakeSelf & { show_interface: ShowInterface };

	const globals = globalThis as unknown as Record<string, unknown>;
	const saved: Record<string, unknown> = {};
	let set_context_vars: SetContextVars;

	beforeAll(async () => {
		for (const key of ['window', 'page_globals', 'SHOW_DEBUG', 'DEDALO_CORE_URL', 'get_label'])
			saved[key] = globals[key];
		globals.window = globalThis;
		globals.page_globals = {
			dedalo_data_lang: 'lg-eng',
			dedalo_data_nolan: 'lg-nolan',
			stream_readers: [],
		};
		globals.SHOW_DEBUG = false;
		globals.DEDALO_CORE_URL = '/dedalo/core';
		globals.get_label = {};

		mock.module(join(CLIENT_COMMON, 'ui.js'), () => ({
			ui: {
				create_dom_element: () => ({ classList: { add() {}, remove() {} }, addEventListener() {} }),
				component: {
					// the `unique` legs below read what the component's node would show
					add_component_warning: (
						node: WarnedNode,
						message: string,
						_type: string,
						_clean: boolean,
						on_click?: unknown,
					) => {
						node.warning_wrap = {
							message,
							link: typeof on_click === 'function',
							remove: () => {},
						};
					},
				},
			},
		}));
		// SPREAD, never truncate — a one-export factory makes css.js exportless for
		// the whole (single-process) tier. A module mock is process-global and no
		// restore hook undoes it, so the surface handed on must stay whole.
		const css_path = join(
			import.meta.dir,
			'..',
			'..',
			'client',
			'dedalo',
			'core',
			'page',
			'js',
			'css.js',
		);
		const real_css = await import(css_path);
		mock.module(css_path, () => ({
			...real_css,
			get_inserted_rules: () => [],
		}));

		set_context_vars = ((await import(COMMON_PATH)) as { set_context_vars: SetContextVars })
			.set_context_vars;
	});

	afterAll(() => {
		for (const key of ['window', 'page_globals', 'SHOW_DEBUG', 'DEDALO_CORE_URL', 'get_label'])
			globals[key] = saved[key];
	});

	const fake_self = (
		context: Record<string, unknown> = {},
		request_config_object?: Record<string, unknown>,
	): FakeSelf => ({
		id: 'ddo_test',
		context: {
			type: 'component',
			model: 'component_input_text',
			tipo: 'test1',
			permissions: 2,
			...context,
		},
		request_config_object,
	});

	describe('show_interface ownership', () => {
		test('A. a context override is cloned, not aliased', () => {
			const source = { button_add: true, tools: true };
			const self = fake_self({ properties: { show_interface: source } });

			set_context_vars(self);

			expect(self.show_interface).not.toBe(source);
			self.show_interface.button_add = false;
			expect(source.button_add).toBe(true);
		});

		test('B. a request_config_object override is cloned, not aliased', () => {
			const source = { button_delete_link_and_record: true };
			const self = fake_self({ properties: {} }, { show: { interface: source } });

			set_context_vars(self);

			expect(self.show_interface).not.toBe(source);
			self.show_interface.button_delete_link_and_record = false;
			expect(source.button_delete_link_and_record).toBe(true);
		});

		test('C. filling the defaults does not add keys to the source', () => {
			const source: Record<string, unknown> = { button_add: false };
			const self = fake_self({ properties: { show_interface: source } });

			set_context_vars(self);

			expect(Object.keys(source)).toEqual(['button_add']);
			expect(source.tools).toBeUndefined();
		});

		test('D. the override wins and every default key is present', () => {
			const self = fake_self({ properties: { show_interface: { button_add: false } } });

			set_context_vars(self);

			expect(self.show_interface.button_add).toBe(false); // override wins
			expect(self.show_interface.tools).toBe(true); // default filled
			expect(self.show_interface.button_delete).toBe(true);
			expect(self.show_interface.read_only).toBe(false);
			expect(self.show_interface.button_edit_options.action_mousedown).toBe('navigate');
		});

		test('E. two default instances do not share one object', () => {
			const a = fake_self();
			const b = fake_self();

			set_context_vars(a);
			set_context_vars(b);

			expect(a.show_interface).not.toBe(b.show_interface);
			a.show_interface.button_add = false;
			expect(b.show_interface.button_add).toBe(true);
		});
	});

	// ────────────────────────────────────────────────────────────────────────────
	// The `unique` warning of component_input_text (RDA-1497,
	// WC-2026-12-25-unique-hidden-duplicate). Here because it needs this file's
	// loader: the REAL component module and its REAL common.js over a mocked ui.
	// ────────────────────────────────────────────────────────────────────────────
	describe('component_input_text — the duplicate warning', () => {
		// biome-ignore lint/suspicious/noExplicitAny: the modules under test are untyped client JS.
		type Client = any;
		let check_duplicates: (self: Client, value: string) => Promise<void>;
		let component_input_text: new () => Client;
		let data_manager: Client;
		let real_request: unknown;

		/** what each door answers, by value; a function may delay or fail */
		let readable: Record<string, unknown>;
		let hidden: Record<string, unknown>;
		let sent: { action: string; body: Client; silent_error?: (error: unknown) => boolean }[];

		const envelope_of = async (answers: Record<string, unknown>, value: string) => {
			const answer = answers[value];
			return typeof answer === 'function' ? await answer() : answer;
		};
		const doors: Record<string, (body: Client) => Promise<unknown>> = {
			read: async (body) => {
				const id = await envelope_of(readable, body.sqo.filter.$and[0].q.value);
				const entries = id === undefined ? [] : [{ section_id: id }];
				return { ok: true, data: { data: [{ tipo: 'test160', entries }] } };
			},
			check_hidden_duplicate: async (body) => {
				const used = await envelope_of(hidden, body.options.value);
				if (used === 'refused') return { ok: false, error: { code: 'perm.denied' } };
				return { ok: true, data: { used_in_hidden_record: used === true } };
			},
		};

		beforeAll(async () => {
			const COMPONENT = join(CLIENT_COMMON, '..', '..', 'component_input_text', 'js');
			({ component_input_text } = await import(join(COMPONENT, 'component_input_text.js')));
			({ check_duplicates } = await import(join(COMPONENT, 'render_edit_component_input_text.js')));
			({ data_manager } = await import(join(CLIENT_COMMON, 'data_manager.js')));
			real_request = data_manager.request;
			data_manager.request = async (options: Client) => {
				sent.push({ action: options.body.action, ...options });
				return await (doors[options.body.action] as (body: Client) => Promise<unknown>)(
					options.body,
				);
			};
		});
		afterAll(() => {
			data_manager.request = real_request;
		});
		beforeEach(() => {
			readable = {};
			hidden = {};
			sent = [];
		});

		const editor = (over: Record<string, unknown> = {}): Client =>
			Object.assign(new component_input_text(), {
				model: 'component_input_text',
				tipo: 'test160',
				section_tipo: 'test65',
				section_id: 7,
				permissions: 2,
				context: { properties: { unique: true } },
				node: { warning_wrap: null },
				...over,
			});
		const shown = (self: Client) =>
			self.node.warning_wrap === null
				? null
				: { message: self.node.warning_wrap.message, link: self.node.warning_wrap.link };
		const actions = () => sent.map((call) => call.action);
		const HIDDEN_WARNING = "Already used in a record you cannot open: 'x'";

		test('a readable duplicate is shown with its link, and the server is asked nothing more', async () => {
			readable = { x: 12 };
			hidden = { x: true };
			const self = editor();
			await check_duplicates(self, 'x');
			expect(shown(self)).toEqual({ message: "Duplicated: 'x' (id: 12)", link: true });
			expect(actions()).toEqual(['read']);
		});

		test('a duplicate the user cannot open is announced without a link; one value, one record asked', async () => {
			hidden = { x: true };
			const self = editor();
			await check_duplicates(self, 'x');
			expect(shown(self)).toEqual({ message: HIDDEN_WARNING, link: false });
			expect(sent[1]?.body).toEqual({
				dd_api: 'dd_component_input_text_api',
				action: 'check_hidden_duplicate',
				source: { tipo: 'test160', section_tipo: 'test65', section_id: 7 },
				options: { value: 'x' },
			});
			// answered once: the same value is not asked again
			await check_duplicates(self, 'x');
			expect(actions()).toEqual(['read', 'check_hidden_duplicate']);
			// and the warning leaves with the duplicate
			await check_duplicates(self, 'free');
			expect(shown(self)).toBeNull();
		});

		test('a refusal is no warning and stays with the caller; a server failure is announced', async () => {
			hidden = { x: 'refused' };
			const self = editor();
			await check_duplicates(self, 'x');
			expect(shown(self)).toBeNull();
			const silent = sent[1]?.silent_error as (error: unknown) => boolean;
			expect(
				['perm.denied', 'perm.out_of_scope', 'request.invalid_source', 'internal.unexpected'].map(
					(code) => silent({ code }),
				),
			).toEqual([true, true, true, false]);
			// not remembered: the next check asks again
			hidden = { x: true };
			await check_duplicates(self, 'x');
			expect(shown(self)).toEqual({ message: HIDDEN_WARNING, link: false });
		});

		test('nothing the server would refuse is asked, and a blank text asks nothing at all', async () => {
			hidden = { x: true };
			for (const over of [{ permissions: 1 }, { section_id: null }, { is_temporal: true }]) {
				const self = editor(over);
				await check_duplicates(self, 'x');
				expect({ over, shown: shown(self) }).toEqual({ over, shown: null });
			}
			expect(actions()).toEqual(['read', 'read', 'read']);
			await check_duplicates(editor(), '   ');
			expect(actions()).toEqual(['read', 'read', 'read']);
		});

		test('only the last check started writes; a destroyed component is left alone', async () => {
			const gate = Promise.withResolvers<boolean>();
			hidden = { x: () => gate.promise };
			const self = editor();
			const slow = check_duplicates(self, 'x');
			await check_duplicates(self, 'free');
			gate.resolve(true);
			await slow;
			expect(shown(self)).toBeNull();

			const gone = Promise.withResolvers<boolean>();
			hidden = { y: () => gone.promise };
			const pending = check_duplicates(self, 'y');
			self.node = null;
			gone.resolve(true);
			expect(await pending).toBeUndefined();
		});
	});
}

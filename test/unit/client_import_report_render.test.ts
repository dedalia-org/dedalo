/**
 * AN IMPORT ANSWER IS SHOWN AS WHAT IT IS (RDA-033) — behavioural, DOM-stubbed.
 *
 * THE FINDING. The MARC21 and Zotero imports answer `ok` for a run that refused files,
 * records or fields: the refusals are payload. The MARC21 client read the envelope alone,
 * said 'Files imported successfully' for a run that wrote nothing, and reloaded the page
 * on the next click. Both tools now show their answer through ONE renderer,
 * client/dedalo/core/tools_common/js/import_report.js, driven here.
 *
 * HOW IT RUNS: a fake `ui.create_dom_element` and a minimal node. No network, no DB.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { join } from 'node:path';
import { isIsolatedGateChild, mirrorIsolatedGate } from '../helpers/isolated_gate.ts';

// ISOLATED GATE (test/helpers/isolated_gate.ts): a substituted client module is process-global.
if (!isIsolatedGateChild(import.meta.path)) mirrorIsolatedGate(import.meta.path);
else {
	const CLIENT_CORE = join(import.meta.dir, '..', '..', 'client', 'dedalo', 'core');
	const UI_PATH = join(CLIENT_CORE, 'common', 'js', 'ui.js');
	const REPORT_PATH = join(CLIENT_CORE, 'tools_common', 'js', 'import_report.js');

	class FakeNode {
		children: FakeNode[] = [];
		parent: FakeNode | null = null;
		classes = new Set<string>();
		listeners: Record<string, (() => void)[]> = {};
		text = '';
		style: Record<string, string> = {};
		dataset: Record<string, string> = {};
		content_data?: FakeNode;
		classList = {
			add: (name: string) => void this.classes.add(name),
			remove: (...names: string[]) => {
				for (const name of names) this.classes.delete(name);
			},
			toggle: (name: string, on: boolean) =>
				void (on ? this.classes.add(name) : this.classes.delete(name)),
		};
		appendChild(child: FakeNode) {
			child.parent = this;
			this.children.push(child);
			return child;
		}
		remove() {
			if (this.parent !== null) {
				this.parent.children = this.parent.children.filter((child) => child !== this);
			}
		}
		replaceChildren() {
			this.children = [];
		}
		querySelectorAll(selector: string): FakeNode[] {
			return this.children.flatMap((child) => [
				...(child.classes.has(selector.slice(1)) ? [child] : []),
				...child.querySelectorAll(selector),
			]);
		}
		addEventListener(type: string, handler: () => void) {
			this.listeners[type] = [...(this.listeners[type] ?? []), handler];
		}
		/** The first descendant (`:scope > ` included) carrying the class. */
		querySelector(selector: string): FakeNode | null {
			const name = selector.slice(selector.lastIndexOf('.') + 1);
			for (const child of this.children) {
				const found = child.classes.has(name) ? child : child.querySelector(selector);
				if (found !== null) return found;
			}
			return null;
		}
		/** Every text under the node, in order. */
		texts(): string[] {
			return [this.text, ...this.children.flatMap((child) => child.texts())].filter(Boolean);
		}
	}

	function createDomElement(options: Record<string, unknown>): FakeNode {
		const node = new FakeNode();
		for (const name of String(options.class_name ?? '').split(' ')) node.classes.add(name);
		node.text = String(options.text_content ?? '');
		if (options.parent instanceof FakeNode) options.parent.appendChild(node);
		return node;
	}

	const GLOBALS = ['get_label', 'window', 'document', 'SHOW_DEBUG'] as const;
	const globals = globalThis as unknown as Record<string, unknown>;
	const saved = GLOBALS.map((name) => [name, globals[name]] as const);
	let reloads = 0;
	let report: {
		show_import_answer: (self: unknown, response: unknown) => FakeNode;
		has_import_issues: (data: unknown, notices?: unknown) => boolean;
	};

	beforeAll(async () => {
		globals.get_label = {
			import_done_with_issues: 'NOT EVERYTHING',
			continue: 'Continue',
		};
		globals.window = { location: { reload: () => (reloads += 1) }, addEventListener() {} };
		globals.document = { querySelector: () => null, addEventListener() {} };
		globals.SHOW_DEBUG = false;
		mock.module(UI_PATH, () => ({
			ui: {
				create_dom_element: createDomElement,
				show_message: (parent: FakeNode, text: string) =>
					createDomElement({ class_name: 'message', text_content: text, parent }),
			},
		}));
		report = await import(REPORT_PATH);
	});

	afterAll(() => {
		for (const [name, value] of saved) globals[name] = value;
		mock.restore();
	});

	function tool() {
		const node = new FakeNode();
		node.content_data = node.appendChild(new FakeNode());
		return {
			node,
			get_tool_label: (name: string) =>
				({ upload_done: 'ALL IMPORTED', upload_error: 'NOT IMPORTED' })[name],
		};
	}

	test('RDA-745: a progress stream that does not open says so and gives the form back', async () => {
		const { render_stream_not_opened } = await import(
			join(CLIENT_CORE, 'common/js/render_common.js')
		);
		const container = new FakeNode();
		container.appendChild(new FakeNode()).text = 'stale';
		const form = new FakeNode();
		form.classes.add('loading');
		const button = form.appendChild(new FakeNode());
		button.classes.add('button_spinner');
		render_stream_not_opened({
			error: { code: 'client.bad_response', message: 'HTTP 502' },
			container,
			lock_items: [form],
		});
		const [why, still] = container.texts();
		expect(why).toContain('502');
		expect(still).toContain('may still be running');
		expect([...form.classes, ...button.classes]).toEqual([]);
	});

	test('RDA-1456: an import or a transcription tells the page that opened its window', async () => {
		const TOOLS = join(CLIENT_CORE, '..', '..', '..', 'tools');
		const load = (tool: string) => import(join(TOOLS, tool, 'js', `render_${tool}.js`));
		// a tool names the client tree by its served place, not by its place on disk
		Bun.plugin({
			name: 'tools-beside-the-client-core',
			setup(build) {
				build.onResolve({ filter: /^(\.\.\/)+core\// }, (args) =>
					(args.importer ?? '').startsWith(TOOLS)
						? { path: join(CLIENT_CORE, args.path.replace(/^(\.\.\/)+core\//, '')) }
						: undefined,
				);
				// the pane splitter: not on disk, and nothing is split here
				build.onResolve({ filter: /split\.es\.js$/ }, () => ({
					path: 'split',
					namespace: 'no-lib',
				}));
				build.onLoad({ filter: /^split$/, namespace: 'no-lib' }, () => ({
					loader: 'object',
					exports: { default: () => undefined },
				}));
			},
		});
		const ONCE_PATH = join(CLIENT_CORE, 'common', 'js', 'unknown_outcome.js');
		const once = { ...(await import(ONCE_PATH)) };
		type Settled = { on_settled: (response: unknown) => void };
		let sent: Settled | undefined;
		const LOST = { ok: false, error: { code: 'client.timeout', message: 'lost' } };
		mock.module(ONCE_PATH, () => ({
			...once,
			request_once: async (_door: string, options: Settled) => {
				sent = options;
				return LOST;
			},
		}));
		const { ui } = await import(UI_PATH);
		ui.tool = { build_content_data: () => new FakeNode() };
		const told: string[] = [];
		const page = globals.window as Record<string, unknown>;
		page.opener = { postMessage: (message: { type: string }) => told.push(message.type) };
		page.location = { ...(page.location as object), origin: 'https://zz.test' };
		let drawn: FakeNode | undefined;
		class Fragment extends FakeNode {
			constructor() {
				super();
				drawn = this;
			}
		}
		const replaced: Record<string, unknown> = {
			DocumentFragment: Fragment,
			SHOW_DEVELOPER: false,
			page_globals: { dedalo_data_lang: 'lg-eng' },
		};
		const before = Object.keys(replaced).map((name) => [name, globals[name]] as const);
		Object.assign(globals, replaced);
		Object.assign(globals.document as object, {
			activeElement: { blur: () => {} },
			body: { scrollHeight: 0 },
		});
		page.scrollTo = () => {};
		const { data_manager } = await import(join(CLIENT_CORE, 'common/js/data_manager.js'));
		const spies = [
			spyOn(data_manager, 'set_local_db_data').mockImplementation(async () => true),
			spyOn(data_manager, 'request_stream').mockImplementation(async () => ({})),
			spyOn(data_manager, 'read_stream').mockImplementation(
				(_stream: unknown, _on_read: unknown, on_done: () => void) => on_done(),
			),
		];
		const caller = { section_tipo: 'test3', section_id: null, tipo: 'test3' };
		try {
			for (const name of ['tool_import_marc21', 'tool_import_zotero']) {
				told.length = 0;
				const part = { render: async () => new FakeNode(), get_components_data: () => [] };
				const self = {
					...tool(),
					caller,
					tool_config: {},
					files_data: [{ name: 'zz.mrc' }],
					service_upload: part,
					service_tmp_section: part,
				};
				const { prototype } = (await load(name))[`render_${name}`];
				await prototype.edit.call(self, { render_level: 'content' });
				await drawn?.querySelector('.processing_import')?.listeners.click?.[0]?.();
				expect(told, name).toEqual(['saving', 'saved']);
				// the answer was lost: the records are found later, and the page is told again
				sent?.on_settled({ ok: true, data: {} });
				expect(told, name).toEqual(['saving', 'saved', 'saved']);
			}
			const { follow_import_job } = await load('tool_import_dedalo_csv');
			told.length = 0;
			let ended: ((frame: object) => void) | undefined;
			follow_import_job({
				self: {
					...tool(),
					caller,
					job_followers: {
						follow: (_id: string, on: { on_done: typeof ended }) => (ended = on.on_done),
					},
				},
				job_id: 'zz_job',
				button_submit: new FakeNode(),
				process_info_container: new FakeNode(),
			});
			expect(told).toEqual([]);
			ended?.({ is_running: false, data: {}, errors: [] });
			expect(told).toEqual(['saved']);
			const { update_process_status } = await load('tool_import_files');
			told.length = 0;
			await update_process_status({
				self: { ...tool(), caller },
				local_db_id: 'zz_run',
				container: Object.assign(new FakeNode(), { firstChild: null }),
				lock_items: [],
			});
			await Bun.sleep(40); // its scroll waits 25 ms, and needs this window
			expect(told).toEqual(['saved']);
			const { refresh_after_server_run } = await load('tool_transcription');
			told.length = 0;
			// the run's language is not the one on show: this editor keeps its text, the page is told
			const editor = { transcription_component: { ...caller, lang: 'lg-eng' } };
			expect(await refresh_after_server_run(editor, 'lg-spa')).toBe('other_language');
			expect(told).toEqual(['saved']);
		} finally {
			mock.module(ONCE_PATH, () => once);
			for (const spy of spies) spy.mockRestore();
			page.opener = null;
			for (const [name, value] of before) {
				if (value === undefined) Reflect.deleteProperty(globals, name);
				else globals[name] = value;
			}
		}
	});

	/** The text nodes and line breaks append_text_lines asks the page for. */
	const textNodes = {
		createTextNode: (text: string) => Object.assign(new FakeNode(), { text }),
		createElement: () => new FakeNode(),
	};

	test('RDA-778: a run’s terminal frame shows its sentence and every failure — partial, stopped, thrown', async () => {
		const { render_run_report } = await import(join(CLIENT_CORE, 'common/js/render_common.js'));
		Object.assign(globals.document as object, textNodes);
		const shown = (frame: Record<string, unknown>) => {
			const container = new FakeNode();
			render_run_report(container, { is_running: false, errors: [], ...frame });
			return container.texts();
		};
		const envelope = (data: Record<string, unknown>) => ({ ok: true, request_id: 'r', data });
		expect(
			shown({
				data: envelope({
					summary: 'Updated 38 of 40 records',
					errors: ['test3/7: locked by another user'],
				}),
			}),
		).toEqual(['Updated 38 of 40 records', 'test3/7: locked by another user']);
		expect(
			shown({ data: envelope({ summary: 'STOPPED at 40 of 900', stopped: true, errors: [] }) }),
		).toEqual(['STOPPED at 40 of 900']);
		expect(shown({ data: { msg: 'record 3' }, errors: ['the run failed'] })).toEqual([
			'the run failed',
		]);
		const typed = shown({
			data: { msg: 'record 3' },
			error: { code: 'maintenance.action_failed', message: 'The action failed' },
		});
		expect(typed.join(' ')).toContain('The action failed');
		// a report issue says WHAT failed and which request to look up
		const issue = { subject: 'test3/7', request_id: 'req-z', code: 'x.y', message: 'It failed' };
		expect(shown({ data: envelope({ errors: [issue] }) }).join(' ')).toBe(
			'test3/7: It failed (request req-z)',
		);
	});

	test('RDA-779: a stream that ends without its terminal frame keeps the handle and says so', async () => {
		const { render_stream } = await import(join(CLIENT_CORE, 'common/js/render_common.js'));
		const { data_manager } = await import(join(CLIENT_CORE, 'common/js/data_manager.js'));
		const kept = spyOn(data_manager, 'set_local_db_data').mockImplementation(async () => true);
		const dropped = spyOn(data_manager, 'delete_local_db_data').mockImplementation(
			async () => true,
		);
		try {
			const panel = (lost: boolean) => {
				const container = new FakeNode();
				Object.defineProperty(container, 'firstChild', { get: () => container.children[0] });
				render_stream({ container, id: 'zz_run', pid: 1, pfile: 'zz.json' }).done({ lost });
				return container;
			};
			const cut = panel(true);
			expect(kept).toHaveBeenCalledTimes(1);
			expect(dropped).not.toHaveBeenCalled();
			expect(cut.texts().join(' ')).toContain('may still be running');
			expect(cut.querySelector('.button_stop_process')).not.toBeNull();
			// control: a run that ended drops its handle and claims nothing
			expect(panel(false).texts().join(' ')).not.toContain('may still be running');
			expect(dropped).toHaveBeenCalledTimes(1);
		} finally {
			kept.mockRestore();
			dropped.mockRestore();
		}
	});

	describe('a stream that stops saying anything about its job', () => {
		// the server's own refusal frame (src/core/api/process_status.ts refusalFrame)
		const REFUSED = {
			is_running: false,
			pid: null,
			data: { msg: 'Not logged' },
			errors: ['Not logged'],
			error: { code: 'auth.not_logged', message: 'Not logged' },
		};
		const RUNNING = { is_running: true, data: { msg: 'record 3 of 900' } };
		const ENDED = { is_running: false, data: { msg: 'done' }, errors: [] };
		const relogins = { count: 0 };
		let dropped: ReturnType<typeof spyOn>;
		let kept: ReturnType<typeof spyOn>;
		let dispatch: {
			set_relogin_renderer_for_test: (renderer: () => Promise<void>) => unknown;
			reset_error_dispatch_state: () => void;
		};
		/** nothing dropped yet, no overlay open yet */
		const watch = () => {
			dropped.mockClear();
			relogins.count = 0;
			dispatch.reset_error_dispatch_state();
			dispatch.set_relogin_renderer_for_test(async () => {
				relogins.count += 1;
			});
		};
		let undo_console: ReturnType<typeof spyOn>;

		beforeAll(async () => {
			const { data_manager } = await import(join(CLIENT_CORE, 'common/js/data_manager.js'));
			dispatch = await import(join(CLIENT_CORE, 'common/js/error_dispatch.js'));
			kept = spyOn(data_manager, 'set_local_db_data').mockImplementation(async () => true);
			dropped = spyOn(data_manager, 'delete_local_db_data').mockImplementation(async () => true);
			undo_console = spyOn(console, 'error').mockImplementation(() => undefined);
			Object.assign(globals.document as object, textNodes);
			globals.HTMLElement = FakeNode;
			globals.page_globals = { stream_readers: [], is_logged: true };
		});
		beforeEach(watch);
		afterAll(() => {
			for (const spy of [kept, dropped, undo_console]) spy.mockRestore();
			dispatch.reset_error_dispatch_state();
			Reflect.deleteProperty(globals, 'HTMLElement');
			Reflect.deleteProperty(globals, 'page_globals');
		});

		const new_container = () => {
			const container = new FakeNode();
			Object.defineProperty(container, 'firstChild', { get: () => container.children[0] });
			return container;
		};
		const LOST_TEXT = 'may still be running';
		const lost_lines = (container: FakeNode) =>
			container.texts().filter((text) => text.includes(LOST_TEXT)).length;

		test('RDA-954: a refusal for the session is not the job’s end, with a caller’s own rendering too', async () => {
			const { render_stream } = await import(join(CLIENT_CORE, 'common/js/render_common.js'));
			for (const callback of [undefined, () => {}]) {
				watch();
				const container = new_container();
				const panel = render_stream({ container, id: 'zz_run', pid: 1, pfile: 'zz.json' });
				panel.update_info_node(RUNNING, callback);
				panel.update_info_node(REFUSED, callback);
				// what the tools call when they have read a terminal frame
				panel.done({ lost: false });
				await Bun.sleep(0);
				expect(dropped).not.toHaveBeenCalled();
				expect(lost_lines(container)).toBe(1);
				expect(container.querySelector('.button_stop_process')?.classes.has('hide')).toBe(false);
				expect(relogins.count).toBe(1);
			}
			// control: the job's own end drops the handle and claims nothing
			watch();
			const container = new_container();
			const panel = render_stream({ container, id: 'zz_run', pid: 1, pfile: 'zz.json' });
			panel.update_info_node(ENDED);
			panel.done({ lost: false });
			expect(dropped).toHaveBeenCalled();
			expect(lost_lines(container)).toBe(0);
			expect(relogins.count).toBe(0);
		});

		test('RDA-1016: the shared tracker tells its caller which end it was, and the panel too', async () => {
			const { data_manager } = await import(join(CLIENT_CORE, 'common/js/data_manager.js'));
			const { update_process_status } = await import(join(CLIENT_CORE, 'common/js/common.js'));
			const stream_of = (frames: unknown[]) =>
				new ReadableStream({
					start(controller) {
						for (const frame of frames) {
							controller.enqueue(new TextEncoder().encode(`data:\n${JSON.stringify(frame)}\n\n`));
						}
						controller.close();
					},
				});
			const open = spyOn(data_manager, 'request_stream');
			const log = spyOn(console, 'log').mockImplementation(() => undefined);
			const track = async (answer: () => Promise<unknown>) => {
				open.mockImplementation(answer);
				const container = new_container();
				const settled = await new Promise<{ is_running?: boolean; lost: boolean }>((resolve) => {
					update_process_status(
						'zz_run',
						1,
						'zz.json',
						container,
						1000,
						(frame: { is_running?: boolean }, end: { lost: boolean }) =>
							resolve({ is_running: frame?.is_running, lost: end.lost }),
					);
				});
				return { ...settled, said: lost_lines(container) };
			};
			try {
				const not_opened = async () => {
					throw new TypeError('Failed to fetch');
				};
				expect(await track(not_opened)).toEqual({ is_running: false, lost: true, said: 1 });
				expect(await track(async () => stream_of([RUNNING]))).toEqual({
					is_running: true,
					lost: true,
					said: 1,
				});
				expect(await track(async () => stream_of([RUNNING, REFUSED]))).toEqual({
					is_running: false,
					lost: true,
					said: 1,
				});
				expect(await track(async () => stream_of([RUNNING, ENDED]))).toEqual({
					is_running: false,
					lost: false,
					said: 0,
				});
			} finally {
				open.mockRestore();
				log.mockRestore();
			}
		});
	});

	const marcAnswer = (data: Record<string, unknown>, notices?: unknown) => ({
		ok: true,
		request_id: 'r1',
		data: { summary: 'S', created: 0, updated: 0, errors: [], failed: [], warnings: [], ...data },
		...(notices === undefined ? {} : { notices }),
	});

	describe('RDA-033: the answer of an import', () => {
		test('a run that refused anything never reads as a success, and every line is shown', () => {
			const self = tool();
			const message = report.show_import_answer(
				self,
				marcAnswer({
					errors: ['a.pdf: not imported — only .mrc files are read'],
					failed: [{ section_id: 7, component_tipo: 'test52', msg: 'no exact year' }],
					warnings: [{ section_id: 8, component_tipo: 'test140', msg: 'WARNING: shortened' }],
				}),
			);
			const texts = message.texts();
			expect(texts[0]).toBe('NOT EVERYTHING');
			expect(texts).not.toContain('ALL IMPORTED');
			expect(texts).toContain('S');
			expect(texts).toContain('a.pdf: not imported — only .mrc files are read');
			expect(texts).toContain('7 test52: no exact year');
			expect(texts).toContain('8 test140: WARNING: shortened');
		});

		test('each kind of loss alone is enough; a plain note is not', () => {
			for (const key of ['errors', 'failed', 'refused', 'attachments', 'warnings']) {
				expect(report.has_import_issues({ [key]: ['x'] }), key).toBe(true);
			}
			expect(report.has_import_issues({}, [{ code: 'x' }])).toBe(true);
			expect(report.has_import_issues({ notices: ['read as Latin-1'], errors: [] })).toBe(false);
		});

		test('a clean run is a success; the page is reloaded by its button only', () => {
			const self = tool();
			const message = report.show_import_answer(self, marcAnswer({ created: 2 }));
			expect(message.texts()[0]).toBe('ALL IMPORTED');
			// the form stays blocked, and a click on the tool or on the report reloads nothing
			expect(self.node.content_data?.classes.has('loading')).toBe(true);
			expect(self.node.listeners.click ?? []).toHaveLength(0);
			expect(message.listeners.click ?? []).toHaveLength(0);
			expect(reloads).toBe(0);
			for (const click of message.querySelector('.button_reload')?.listeners.click ?? []) click();
			expect(reloads).toBe(1);
		});

		test('a second answer replaces the first', () => {
			const self = tool();
			report.show_import_answer(self, marcAnswer({ errors: ['one'] }));
			report.show_import_answer(self, marcAnswer({}));
			expect(self.node.children.filter((child) => child.classes.has('msg_container'))).toHaveLength(
				1,
			);
		});
	});
}

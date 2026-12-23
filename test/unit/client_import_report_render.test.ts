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

import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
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
		mock.module(UI_PATH, () => ({ ui: { create_dom_element: createDomElement } }));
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

/**
 * THE EPIGRAPHY TEXT MIRRORS — `mirror_portal_text_nodes` of
 *   tools/tool_numisdata_epigraphy/js/render_tool_numisdata_epigraphy.js
 * driven through the REAL module (RCY-304).
 *
 * Every `save_<id_base>` event of a legend/design/symbol/mark/edge portal
 * re-mirrors that portal's text container, and each locator costs two round
 * trips (load the text component, count its relations), so the calls OVERLAP.
 * The defect: the container was emptied FIRST and every rendered node appended
 * into it as it arrived, so two overlapping calls left both calls' nodes —
 * every mirrored text duplicated. Legs:
 *  1. a SLOWER first call (finishes last) appends nothing: the container holds
 *     exactly the newer call's nodes;
 *  2. a SLOWER second call: the faster first call's nodes are replaced, not
 *     added to — again exactly the newer call's nodes;
 *  3. one failed count (no `total`) omits that badge only: the remaining
 *     mirrors still render, with their badges;
 *  4. a single call replaces whatever the container held before.
 *  5/6. what is typed in a shown text while the new ones load is SAVED before the
 *     text is replaced, and the new one shows it (RDA-1275); one that cannot be
 *     saved is kept as a pending edit, never destroyed;
 *  7. the same door in tool_common load_component: a replaced component (the
 *     transcription of another lang) saves what was typed before the new one reads.
 *
 * HERMETIC + ISOLATED GATE (ui.js substituted; a resolver plugin maps the
 * tool's serving-relative `../../../core/` imports onto client/dedalo/core).
 * No database, no network: the round trips are fakes the legs hold and release.
 */

import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { plugin } from 'bun';
import { isIsolatedGateChild, mirrorIsolatedGate } from '../helpers/isolated_gate.ts';

if (!isIsolatedGateChild(import.meta.path)) mirrorIsolatedGate(import.meta.path);
else {
	const CLIENT_CORE = join(import.meta.dir, '..', '..', 'client', 'dedalo', 'core');
	const TOOLS_ROOT = join(import.meta.dir, '..', '..', 'tools');
	const RENDER_PATH = join(
		TOOLS_ROOT,
		'tool_numisdata_epigraphy',
		'js',
		'render_tool_numisdata_epigraphy.js',
	);

	// The serving alias (/dedalo/tools/* imports back into /dedalo/core/*), for
	// importers under tools/ only, and only when plain resolution has no file.
	plugin({
		name: 'tool-numisdata-epigraphy-serve-alias',
		setup(build) {
			build.onResolve({ filter: /^\.\.?\// }, (args) => {
				const importer = args.importer ?? '';
				if (!importer.startsWith(TOOLS_ROOT)) return undefined;
				const direct = resolve(dirname(importer), args.path);
				if (existsSync(direct)) return { path: direct };
				const matched = args.path.match(/(?:^|\/)core\/(.+)$/);
				const rest = matched?.[1];
				if (rest !== undefined && existsSync(join(CLIENT_CORE, rest)))
					return { path: join(CLIENT_CORE, rest) };
				return undefined;
			});
		},
	});

	// ── fake DOM: just what the mirror touches ────────────────────────────────
	class FakeEl {
		children: FakeEl[] = [];
		className: string;
		textContent = '';
		text_mirror_generation?: number;
		inert = false;
		constructor(className = '', textContent = '') {
			this.className = className;
			this.textContent = textContent;
		}
		appendChild(child: FakeEl | FakeFragment): FakeEl | FakeFragment {
			if (child instanceof FakeFragment) this.children.push(...child.take());
			else this.children.push(child);
			return child;
		}
		replaceChildren(...nodes: Array<FakeEl | FakeFragment>) {
			this.children = [];
			for (const node of nodes) this.appendChild(node);
		}
		addEventListener() {}
	}
	class FakeFragment {
		children: FakeEl[] = [];
		appendChild(child: FakeEl) {
			this.children.push(child);
			return child;
		}
		take(): FakeEl[] {
			const taken = this.children;
			this.children = [];
			return taken;
		}
	}

	mock.module(join(CLIENT_CORE, 'common', 'js', 'ui.js'), () => ({
		ui: {
			create_dom_element: (options: {
				class_name?: string;
				text_content?: string;
				parent?: FakeEl;
			}) => {
				const el = new FakeEl(options?.class_name ?? '', options?.text_content ?? '');
				options?.parent?.appendChild(el);
				return el;
			},
			activate_tooltips: () => {},
		},
	}));

	const g = globalThis as Record<string, unknown>;
	const saved: Record<string, unknown> = {};
	let mirror: (self: unknown, options: Record<string, unknown>) => Promise<boolean>;
	let register: (instance: unknown) => void;
	let deregister: (instance: unknown) => void;
	let unsaved: () => unknown[];

	beforeAll(async () => {
		for (const key of [
			'page_globals',
			'get_label',
			'SHOW_DEBUG',
			'SHOW_DEVELOPER',
			'DocumentFragment',
			'Node',
			'window',
			'document',
		]) {
			saved[key] = g[key];
		}
		g.window = g.window ?? g;
		g.Node = { ELEMENT_NODE: 1 };
		g.SHOW_DEVELOPER = false;
		g.document = { createElement: () => new FakeEl(), body: new FakeEl() };
		g.page_globals = { page_error: null };
		g.get_label = {};
		g.SHOW_DEBUG = false;
		g.DocumentFragment = FakeFragment;
		mirror = (await import(RENDER_PATH)).mirror_portal_text_nodes;
		const events = await import(join(CLIENT_CORE, 'common', 'js', 'events.js'));
		register = events.register_unsaved_instance;
		deregister = events.deregister_unsaved_instance;
		unsaved = events.get_unsaved_instances;
	});
	afterAll(() => {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete g[key];
			else g[key] = value;
		}
		mock.restore();
	});

	// ── the situation: a portal on the generic test TLD + a fake tool instance ──
	type Locator = { section_tipo: string; section_id: string };
	const locator = (id: string): Locator => ({ section_tipo: 'test3', section_id: id });

	/**
	 * A fake tool instance. Round trips of the ids in `held` wait until
	 * `release()`; `totals` maps an id to its count answer (default {total: 7}).
	 */
	function fakeTool(held: string[] = [], totals: Record<string, unknown> = {}) {
		let open: () => void = () => {};
		const gate = new Promise<void>((done) => {
			open = done;
		});
		const wait = async (id: string) => {
			if (held.includes(id)) await gate;
		};
		/** What the server holds, by record. */
		const stored: Record<string, string> = {};
		type Fake = {
			id: string;
			destroyed: boolean;
			refuse: boolean;
			type_text: (text: string) => void;
			[key: string]: unknown;
		};
		const self = {
			ar_instances: [] as Fake[],
			get_tool_label: (key: string) => (key === 'used_in' ? 'Used in' : key),
			get_component: async (request: { data: Locator }) => {
				await wait(request.data.section_id);
				const id = request.data.section_id;
				const read = stored[id];
				const entries = () => ({ entries: [{ id: 1, value: read ?? null }] });
				/** The editor's debounced text: nobody but commit_typing knows of it yet. */
				let typed: string | null = null;
				const instance: Fake = {
					id,
					destroyed: false,
					refuse: false,
					caller: self,
					events_tokens: [],
					data: { ...entries(), changed_data: [] as unknown[] },
					db_data: entries(),
					type_text: (text) => {
						typed = text;
					},
					commit_typing: async () => {
						if (typed === null) return;
						(instance.data as { changed_data: unknown[] }).changed_data = [
							{ action: 'update', id: 1, value: typed },
						];
						typed = null;
						register(instance);
					},
					save: async () => {
						if (instance.refuse) return false;
						const data = instance.data as { changed_data: { value: string }[] };
						stored[id] = data.changed_data[0]?.value as string;
						instance.db_data = { entries: [{ id: 1, value: stored[id] }] };
						data.changed_data = [];
						deregister(instance);
						return true;
					},
					render: async () => new FakeEl('text', read ?? id),
					destroy: async () => {
						instance.destroyed = true;
						typed = null;
					},
				};
				self.ar_instances.push(instance);
				return instance;
			},
			get_relations: async (request: { data: Locator; count: boolean }) => {
				await wait(request.data.section_id);
				const id = request.data.section_id;
				return id in totals ? totals[id] : { total: 7 };
			},
		};
		return { self, stored, release: () => open() };
	}

	const portal = (...ids: string[]) => ({ data: { entries: ids.map(locator) } });
	const shown = (node: FakeEl) => node.children.map((child) => child.textContent);
	const badges = (node: FakeEl) =>
		node.children.map(
			(child) => child.children.filter((c) => c.className === 'count').map((c) => c.textContent)[0],
		);
	const settle = () => new Promise((done) => setTimeout(done, 0));
	const options = (caller: unknown, node: FakeEl) => ({
		caller,
		node,
		role: 'legend_text',
		name: 'obverse_legend_text',
	});

	describe('RCY-304: overlapping save events leave exactly one set of mirrored text nodes', () => {
		test('1. a slower FIRST call (finishes last) appends nothing; the newer call owns the container', async () => {
			const { self, release } = fakeTool(['101', '102']);
			const node = new FakeEl('text_container');
			const caller = portal('101', '102');
			const first = mirror(self, options(caller, node));
			caller.data.entries = ['103', '104', '105'].map(locator); // the portal saved again
			const second = await mirror(self, options(caller, node));
			expect(second).toBe(true);
			expect(shown(node)).toEqual(['103', '104', '105']);
			release();
			expect(await first, 'a superseded call reports it applied nothing').toBe(false);
			await settle();
			expect(shown(node)).toEqual(['103', '104', '105']);
			expect(badges(node)).toEqual(['Used in: 7', 'Used in: 7', 'Used in: 7']);
			// the superseded call retired its own instance, never a shown one (RCZ-209)
			expect(self.ar_instances.map((el) => [el.id, el.destroyed])).toEqual([
				['103', false],
				['104', false],
				['105', false],
			]);
		});

		test('2. a slower SECOND call: the first call’s nodes are replaced, never added to', async () => {
			const { self, release } = fakeTool(['103']);
			const node = new FakeEl('text_container');
			const caller = portal('101', '102');
			const first = mirror(self, options(caller, node));
			caller.data.entries = ['103', '104', '105'].map(locator);
			const second = mirror(self, options(caller, node));
			await settle();
			release();
			const applied = await Promise.all([first, second]);
			await settle();
			expect(applied[1]).toBe(true);
			expect(shown(node)).toEqual(['103', '104', '105']);
		});

		test('3. one failed count omits that badge only; the remaining mirrors still render', async () => {
			const { self } = fakeTool([], { '101': undefined, '102': null });
			const node = new FakeEl('text_container');
			expect(await mirror(self, options(portal('101', '102', '103'), node))).toBe(true);
			expect(shown(node)).toEqual(['101', '102', '103']);
			expect(badges(node)).toEqual([undefined, undefined, 'Used in: 7']);
		});

		test('4. a single call replaces what the container held before', async () => {
			const { self } = fakeTool();
			const node = new FakeEl('text_container');
			node.appendChild(new FakeEl('text', 'stale'));
			expect(await mirror(self, options(portal('101'), node))).toBe(true);
			expect(shown(node)).toEqual(['101']);
			expect(node.children.length).toBe(1); // FLOOR: the stale node is gone, one mirror stands
			expect(await mirror(self, options(portal(), node))).toBe(true);
			expect(shown(node), 'an emptied portal empties its mirror').toEqual([]);
		});
	});

	describe('RDA-1275: a text typed while its replacement loads', () => {
		test('5. is saved before the swap, and the new text shows it; closed to typing only meanwhile', async () => {
			const { self, stored, release } = fakeTool(['102']);
			const node = new FakeEl('text_container');
			expect(await mirror(self, options(portal('101'), node))).toBe(true);
			const old = self.ar_instances[0];
			// the portal gains 102; its round trips are slow, and 101 is read before the edit
			const again = mirror(self, options(portal('101', '102'), node));
			await settle();
			expect(node.inert, 'typing goes on while the new texts load').toBe(false);
			old?.type_text('VICTORIA');
			release();
			expect(await again).toBe(true);
			expect(stored['101']).toBe('VICTORIA');
			expect(shown(node)).toEqual(['VICTORIA', '102']);
			expect(old?.destroyed).toBe(true);
			expect(self.ar_instances).toHaveLength(2);
			expect(node.inert).toBe(false);
		});

		test('6. and cannot be saved: kept pending, never destroyed', async () => {
			const { self } = fakeTool();
			const node = new FakeEl('text_container');
			await mirror(self, options(portal('101'), node));
			const old = self.ar_instances[0];
			if (old) old.refuse = true;
			old?.type_text('VICTORIA');
			expect(await mirror(self, options(portal('101'), node))).toBe(true);
			expect(old?.destroyed).toBe(false);
			expect(unsaved()).toContain(old);
			expect(self.ar_instances).not.toContain(old as never);
			deregister(old);
		});

		test('7. load_component: the component it replaces is saved before the new one reads the record', async () => {
			const { load_component } = await import(
				join(CLIENT_CORE, 'tools_common', 'js', 'tool_common.js')
			);
			const { add_instance, delete_instance, key_instances_builder } = await import(
				join(CLIENT_CORE, 'common', 'js', 'instances.js')
			);
			const { self, stored } = fakeTool();
			const old = await self.get_component({ data: locator('101') });
			old.type_text('VICTORIA');
			const request = {
				self,
				model: 'component_text_area',
				mode: 'edit',
				tipo: 'test17',
				section_tipo: 'test3',
				section_id: '101',
				lang: 'lg-eng',
				type: 'component',
			};
			let read: string | undefined;
			const next = {
				build: async () => {
					read = stored['101'];
				},
			};
			const key = key_instances_builder(request);
			add_instance(key, next);
			try {
				expect(await load_component({ ...request, to_delete_instances: [old] })).toBe(next);
			} finally {
				delete_instance(key);
			}
			expect(read).toBe('VICTORIA');
			expect(old.destroyed).toBe(true);
			expect(self.ar_instances as unknown[]).toEqual([next]);
		});
	});
}

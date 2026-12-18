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
		type Fake = { id: string; destroyed: boolean };
		const self = {
			ar_instances: [] as Fake[],
			get_tool_label: (key: string) => (key === 'used_in' ? 'Used in' : key),
			get_component: async (request: { data: Locator }) => {
				await wait(request.data.section_id);
				const instance = {
					id: request.data.section_id,
					destroyed: false,
					render: async () => new FakeEl('text', request.data.section_id),
					destroy: async () => {
						instance.destroyed = true;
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
		return { self, release: () => open() };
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
}

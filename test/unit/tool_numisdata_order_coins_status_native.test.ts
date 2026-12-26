/**
 * THE ORIGINAL / COPY STATUS LABEL — `set_original_copy` of
 *   tools/tool_numisdata_order_coins/js/tool_numisdata_order_coins.js
 * driven through the REAL tool module (RCY-307).
 *
 * After a STORED write the coin shows the stored status ('label_original' /
 * 'label_copy'). A coin has TWO radios with ONE LABEL EACH (RCZ-208: this gate
 * modelled a single shared label, and passed while the tile showed both). Legs:
 *  1. a Copy re-classified Original and an Original re-classified Copy each
 *     end showing ONE status — the new one;
 *  2. a refused write leaves the coin as it was (the status was not stored)
 *     and is reported in `failed`.
 *  3. the ticked copies are ADDED to an original's equivalents, one insert each
 *     (RDA-875: a set_data erased the links the screen does not show);
 *  4. an Original ticked alone writes nothing to its equivalents.
 *  5. a stored status is in the portal's data, where a tile built again (a sort,
 *     the row window) reads it; a refused one is not (RDA-1184);
 *  6. a tick is the portal's: a tile the row window released is ticked still, for
 *     the header button and for the tile built again; stored, it is gone (RDA-1065).
 *  7. the word beside a radio ticks it, as the radio does, and empties a ticked one
 *     (RDF-38: the label named no radio, so its click could only empty).
 * The tile's real two-label DOM: test_tool_numisdata_order_coins.js.
 *
 * HERMETIC + ISOLATED GATE (ui.js / css.js substituted, instances.js spread
 * with a fake `get_instance` whose `change_value` answers per coin; a resolver
 * plugin maps the tool's serving-relative `../../../core/` imports onto
 * client/dedalo/core). No database, no network.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { plugin } from 'bun';
import { isIsolatedGateChild, mirrorIsolatedGate } from '../helpers/isolated_gate.ts';

if (!isIsolatedGateChild(import.meta.path)) mirrorIsolatedGate(import.meta.path);
else {
	const CLIENT_CORE = join(import.meta.dir, '..', '..', 'client', 'dedalo', 'core');
	const TOOLS_ROOT = join(import.meta.dir, '..', '..', 'tools');
	const TOOL_PATH = join(
		TOOLS_ROOT,
		'tool_numisdata_order_coins',
		'js',
		'tool_numisdata_order_coins.js',
	);

	// The serving alias (/dedalo/tools/* imports back into /dedalo/core/*), for
	// importers under tools/, and only when plain resolution has no file.
	plugin({
		name: 'tool-numisdata-order-coins-status-serve-alias',
		setup(build) {
			build.onResolve({ filter: /^\.\.?\// }, (args) => {
				const importer = args.importer ?? '';
				// … and the client's own imports of a tool, by its served place
				const tool = args.path.match(/^(?:\.\.\/){3}tools\/(.+)$/)?.[1];
				if (tool !== undefined && !importer.startsWith(TOOLS_ROOT)) {
					return { path: join(TOOLS_ROOT, tool) };
				}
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

	// ── fake DOM: a label's classList is all the status touches ────────────────
	class FakeClassList {
		private set = new Set<string>();
		add(...names: string[]) {
			for (const n of names) this.set.add(n);
		}
		remove(...names: string[]) {
			for (const n of names) this.set.delete(n);
		}
		contains(name: string) {
			return this.set.has(name);
		}
		toggle(name: string, force: boolean) {
			if (force) this.set.add(name);
			else this.set.delete(name);
		}
		list(): string[] {
			return [...this.set].sort();
		}
	}
	class FakeEl {
		children: FakeEl[] = [];
		classList = new FakeClassList();
		dataset: Record<string, string> = {};
		id = '';
		checked = false;
		attributes: Record<string, string> = {};
		listeners: [string, (event: object) => void][] = [];
		appendChild(child: FakeEl) {
			this.children.push(child);
			return child;
		}
		addEventListener(type: string, listener: (event: object) => void) {
			this.listeners.push([type, listener]);
		}
		setAttribute(name: string, value: string) {
			this.attributes[name] = value;
		}
		fire(type: string): boolean {
			let kept = true;
			const event = { altKey: false, preventDefault: () => (kept = false) };
			for (const [name, listener] of this.listeners) if (name === type) listener(event);
			return kept;
		}
	}
	/** Every node the real page would hold by its id. */
	const by_id = new Map<string, FakeEl>();

	const g = globalThis as Record<string, unknown>;
	const saved: Record<string, unknown> = {};
	for (const key of [
		'page_globals',
		'Node',
		'get_label',
		'SHOW_DEBUG',
		'SHOW_DEVELOPER',
		'window',
		'document',
	]) {
		saved[key] = g[key];
	}
	g.window = g.window ?? g;
	g.page_globals = { page_error: null };
	g.Node = { ELEMENT_NODE: 1 };
	g.get_label = {};
	g.SHOW_DEBUG = false;
	g.SHOW_DEVELOPER = false;
	g.document = { createElement: () => new FakeEl(), body: new FakeEl() };

	mock.module(join(CLIENT_CORE, 'common', 'js', 'ui.js'), () => ({
		ui: {
			create_dom_element: (options: { parent?: FakeEl; id?: string }) => {
				const el = new FakeEl();
				if (options?.id) {
					el.id = options.id;
					by_id.set(options.id, el);
				}
				options?.parent?.appendChild(el);
				return el;
			},
			activate_tooltips: () => {},
		},
	}));
	const CSS_PATH = join(CLIENT_CORE, 'page', 'js', 'css.js');
	const real_css = await import(CSS_PATH);
	mock.module(CSS_PATH, () => ({ ...real_css, get_inserted_rules: () => [] }));

	/** The coins whose writes the fake server refuses, and every write it saw. */
	const refused = new Set<string>();
	const writes: Array<{
		tipo: string;
		section_id: string;
		changed_data: { action: string; value?: unknown }[];
	}> = [];
	const api_error = await import(join(CLIENT_CORE, 'common', 'js', 'api_error.js'));
	const INSTANCES_PATH = join(CLIENT_CORE, 'common', 'js', 'instances.js');
	const real_instances = await import(INSTANCES_PATH);
	mock.module(INSTANCES_PATH, () => ({
		...real_instances,
		get_instance: async (options: { tipo: string; section_id: string }) => ({
			data: { entries: [{ id: 1 }] },
			build: async () => true,
			change_value: async ({ changed_data }: { changed_data: { action: string }[] }) => {
				writes.push({ tipo: options.tipo, section_id: options.section_id, changed_data });
				// the save door's own envelope (Q8.1): a refusal carries its ApiError
				return refused.has(options.section_id)
					? api_error.client_refusal('refused_item', 'refused by the fake server')
					: api_error.client_success(null);
			},
		}),
	}));

	// biome-ignore lint/suspicious/noExplicitAny: the module under test is untyped client JS
	let module: any;
	// biome-ignore lint/suspicious/noExplicitAny: the module under test is untyped client JS
	let ticks: any;
	beforeAll(async () => {
		module = await import(TOOL_PATH);
		ticks = await import(join(dirname(TOOL_PATH), 'coin_ticks.js'));
	});
	afterAll(() => {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete g[key];
			else g[key] = value;
		}
		mock.restore();
	});

	// ── the situation: two coins of the generic test section ──────────────────
	function tool() {
		const self = Object.create(module.tool_numisdata_order_coins.prototype);
		self.coins = {
			datum: {
				data: [] as Record<string, unknown>[],
				context: [
					{
						tipo: module.ORDER_COINS_TIPOS.discard,
						model: 'component_select',
						mode: 'edit',
						section_tipo: 'test3',
						lang: 'lg-nolan',
						section_lang: 'lg-eng',
						type: 'component',
					},
				],
			},
		};
		return self;
	}
	/** A coin as the mosaic renders it: one radio + ONE LABEL OF ITS OWN per status. */
	function coin(section_id: string, stored: 'original' | 'copy') {
		const radio = (status: string) => {
			const label = new FakeEl();
			label.classList.add('radio_label');
			if (status === stored) label.classList.add(`label_${status}`);
			return { section_id, checked: false, label, status_inputs: {} as Record<string, unknown> };
		};
		const inputs = { original: radio('original'), copy: radio('copy') };
		inputs.original.status_inputs = inputs.copy.status_inputs = inputs;
		return inputs;
	}
	const shown = (inputs: ReturnType<typeof coin>) =>
		[...inputs.original.label.classList.list(), ...inputs.copy.label.classList.list()].filter(
			(name) => name !== 'radio_label',
		);

	describe('RCY-307: a stored Original/Copy write leaves EXACTLY the new status on the label', () => {
		test('1. Copy → Original and Original → Copy: each coin shows only its new status', async () => {
			refused.clear();
			writes.length = 0;
			const was_copy = coin('101', 'copy');
			const was_original = coin('102', 'original');
			was_copy.original.checked = was_original.copy.checked = true;
			expect([shown(was_copy), shown(was_original)]).toEqual([['label_copy'], ['label_original']]);
			const result = await tool().set_original_copy({
				ar_original: [was_copy.original],
				ar_copies: [was_original.copy],
			});
			expect(result).toEqual({ ok: true, failed: [] });
			expect(shown(was_copy)).toEqual(['label_original']);
			expect(shown(was_original)).toEqual(['label_copy']);
			expect(was_copy.original.label.classList.list()).toContain('radio_label');
			expect(was_copy.original.checked || was_original.copy.checked).toBe(false);
			// the situation is the one the tool writes: both coins' discard + the equivalents
			expect(writes.filter((w) => w.tipo === module.ORDER_COINS_TIPOS.discard).length).toBe(2);
		});

		test('2. a refused write leaves the coin as it was and reports it', async () => {
			refused.clear();
			refused.add('101');
			const was_copy = coin('101', 'copy');
			const result = await tool().set_original_copy({
				ar_original: [was_copy.original],
				ar_copies: [],
			});
			expect(result.ok).toBe(false);
			expect(result.failed).toEqual(['101']);
			expect(shown(was_copy)).toEqual(['label_copy']);
		});
	});

	describe('RDA-875: the links an original already holds are never replaced', () => {
		const equivalents = () =>
			writes
				.filter((w) => w.tipo === module.ORDER_COINS_TIPOS.equivalents)
				.map((w) => [w.section_id, w.changed_data]);
		beforeEach(() => {
			refused.clear();
			writes.length = 0;
		});

		test('3. each ticked copy is one insert on the original', async () => {
			const result = await tool().set_original_copy({
				ar_original: [coin('101', 'original').original],
				ar_copies: [coin('104', 'copy').copy, coin('105', 'copy').copy],
			});
			expect(result).toEqual({ ok: true, failed: [] });
			const insert = (section_id: string) => ({
				action: 'insert',
				value: { section_id, section_tipo: 'test3' },
			});
			expect(equivalents()).toEqual([['101', [insert('104'), insert('105')]]]);
		});

		test('4. an Original ticked alone stores its status and leaves its links alone', async () => {
			const result = await tool().set_original_copy({
				ar_original: [coin('101', 'copy').original],
				ar_copies: [],
			});
			expect(result.ok).toBe(true);
			expect(writes.map((w) => w.tipo)).toEqual([module.ORDER_COINS_TIPOS.discard]);
		});
	});

	describe('RDA-1184 / RDA-1065: the portal, not the tile, holds the status and the ticks', () => {
		const item = (section_id: string, status: string) => ({
			tipo: module.ORDER_COINS_TIPOS.discard,
			section_tipo: 'test3',
			section_id,
			entries: [{ section_id: status, section_tipo: module.ORDER_COINS_TIPOS.discard_list }],
		});
		beforeEach(() => {
			refused.clear();
			writes.length = 0;
		});

		test('5. a stored status replaces the one in the data (or is added to it), a refused one does not', async () => {
			const self = tool();
			self.coins.datum.data = [item('101', '1'), item('103', '1')];
			refused.add('103');
			await self.set_original_copy({
				ar_original: [],
				ar_copies: [{ section_id: '101' }, { section_id: 102 }, { section_id: '103' }],
			});
			const status = ['101', '102', '103'].map((id) =>
				ticks
					.coin_status_item(self.coins, id, module.ORDER_COINS_TIPOS.discard)
					?.entries.map((entry: { section_id: string }) => entry.section_id),
			);
			expect(status).toEqual([['2'], ['2'], ['1']]);
		});

		test('6. ticks outlive their tile, are those of the page on screen, and end when applied', async () => {
			const self = tool();
			self.coins.data = { entries: ['101', '102', '103'].map((section_id) => ({ section_id })) };
			ticks.set_coin_tick(self.coins, '101', 'original');
			ticks.set_coin_tick(self.coins, 102, 'copy');
			ticks.set_coin_tick(self.coins, '103', 'copy');
			ticks.set_coin_tick(self.coins, '103', null);
			ticks.set_coin_tick(self.coins, '900', 'copy'); // of another page
			const ar_original = ticks.ticked_coins(self.coins, 'original');
			const ar_copies = ticks.ticked_coins(self.coins, 'copy');
			expect([ar_original, ar_copies]).toEqual([[{ section_id: '101' }], [{ section_id: '102' }]]);
			// the tile 102 has NOW (built again) is the one that shows the result
			const rebuilt = coin('102', 'original');
			rebuilt.copy.checked = true;
			ticks.keep_coin_inputs(self.coins, '102', rebuilt);
			expect(await self.set_original_copy({ ar_original, ar_copies })).toEqual({
				ok: true,
				failed: [],
			});
			expect(shown(rebuilt)).toEqual(['label_copy']);
			expect(rebuilt.copy.checked).toBe(false);
			expect(ticks.coin_tick(self.coins, '101')).toBeNull();
			expect(ticks.coin_tick(self.coins, '102')).toBeNull();
			expect(writes.map((write) => [write.tipo, write.section_id])).toEqual([
				[module.ORDER_COINS_TIPOS.discard, '101'],
				[module.ORDER_COINS_TIPOS.equivalents, '101'],
				[module.ORDER_COINS_TIPOS.discard, '102'],
			]);
		});

		test('7. a click on the word ticks an empty radio and empties a ticked one', async () => {
			const { render_column_original_copy } = await import(
				join(dirname(TOOL_PATH), 'view_coins_mosaic_portal.js')
			);
			const before = g.DocumentFragment;
			g.DocumentFragment = FakeEl;
			const coins = {
				...tool().coins,
				data: { entries: [{ section_id: '104' }] },
				caller: { get_tool_label: () => null, ordered_coins: { datum: { data: [] } } },
			};
			try {
				const locator = { section_tipo: 'test3', section_id: '104' };
				render_column_original_copy({ locator, caller: coins });
			} finally {
				if (before === undefined) Reflect.deleteProperty(g, 'DocumentFragment');
				else g.DocumentFragment = before;
			}
			/** What the browser does with a click on a label its listeners let through. */
			const click_word = (status: string) => {
				const { label } = by_id.get(`${status}_104`) as FakeEl & { label: FakeEl };
				const radio = label.fire('click') ? by_id.get(label.attributes.for ?? '') : undefined;
				if (radio !== undefined && !radio.checked) {
					radio.checked = true;
					radio.fire('change');
				}
				return ticks.coin_tick(coins, '104');
			};
			expect(click_word('original')).toBe('original');
			expect(click_word('original')).toBeNull();
			expect(click_word('copy')).toBe('copy');
			expect(click_word('copy')).toBeNull();
		});
	});
}

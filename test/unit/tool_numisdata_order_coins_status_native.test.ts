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
	// importers under tools/ only, and only when plain resolution has no file.
	plugin({
		name: 'tool-numisdata-order-coins-status-serve-alias',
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
		appendChild(child: FakeEl) {
			this.children.push(child);
			return child;
		}
		addEventListener() {}
		setAttribute() {}
	}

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
			create_dom_element: (options: { parent?: FakeEl }) => {
				const el = new FakeEl();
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
	beforeAll(async () => {
		module = await import(TOOL_PATH);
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
}

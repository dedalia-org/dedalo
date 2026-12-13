/**
 * THE ORIGINAL / COPY STATUS LABEL — `set_original_copy` of
 *   tools/tool_numisdata_order_coins/js/tool_numisdata_order_coins.js
 * driven through the REAL tool module (RCY-307).
 *
 * After a STORED write the coin's radio label shows the stored status
 * ('label_original' / 'label_copy'). The defect: the label only ever GAINED
 * the new class, so a coin re-classified Copy → Original (or back) showed
 * both. The contract: the label holds EXACTLY the stored status. Legs:
 *  1. a Copy re-classified Original and an Original re-classified Copy each
 *     end with ONE status class — the new one;
 *  2. a refused write leaves the label as it was (the status was not stored)
 *     and is reported in `failed`;
 *  3. mark_coin_status itself: exactly one status class, unrelated classes kept.
 *
 * HERMETIC + ISOLATED GATE (ui.js / css.js substituted, instances.js spread
 * with a fake `get_instance` whose `change_value` answers per coin; a resolver
 * plugin maps the tool's serving-relative `../../../core/` imports onto
 * client/dedalo/core). No database, no network.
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
	const writes: Array<{ tipo: string; section_id: string }> = [];
	const INSTANCES_PATH = join(CLIENT_CORE, 'common', 'js', 'instances.js');
	const real_instances = await import(INSTANCES_PATH);
	mock.module(INSTANCES_PATH, () => ({
		...real_instances,
		get_instance: async (options: { tipo: string; section_id: string }) => ({
			data: { entries: [{ id: 1 }] },
			build: async () => true,
			change_value: async () => {
				writes.push({ tipo: options.tipo, section_id: options.section_id });
				return { ok: !refused.has(options.section_id) };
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
	function coin(section_id: string, ...classes: string[]) {
		const label = new FakeEl();
		label.classList.add(...classes);
		return { section_id, checked: true, label };
	}

	describe('RCY-307: a stored Original/Copy write leaves EXACTLY the new status on the label', () => {
		test('1. Copy → Original and Original → Copy: each label holds only its new status', async () => {
			refused.clear();
			writes.length = 0;
			const was_copy = coin('101', 'label_copy', 'radio_label');
			const was_original = coin('102', 'label_original', 'radio_label');
			const result = await tool().set_original_copy({
				ar_original: [was_copy],
				ar_copies: [was_original],
			});
			expect(result).toEqual({ ok: true, failed: [] });
			expect(was_copy.label.classList.list()).toEqual(['label_original', 'radio_label']);
			expect(was_original.label.classList.list()).toEqual(['label_copy', 'radio_label']);
			expect(was_copy.checked || was_original.checked).toBe(false);
			// the situation is the one the tool writes: both coins' discard + the equivalents
			expect(writes.filter((w) => w.tipo === module.ORDER_COINS_TIPOS.discard).length).toBe(2);
		});

		test('2. a refused write leaves the label as it was and reports the coin', async () => {
			refused.clear();
			refused.add('101');
			const was_copy = coin('101', 'label_copy');
			const result = await tool().set_original_copy({ ar_original: [was_copy], ar_copies: [] });
			expect(result.ok).toBe(false);
			expect(result.failed).toEqual(['101']);
			expect(was_copy.label.classList.list()).toEqual(['label_copy']);
		});

		test('3. mark_coin_status: exactly one status class, unrelated classes kept', () => {
			const label = new FakeEl();
			label.classList.add('label_original', 'label_copy', 'radio_label');
			module.mark_coin_status(label, 'copy');
			expect(label.classList.list()).toEqual(['label_copy', 'radio_label']);
			module.mark_coin_status(label, 'original');
			expect(label.classList.list()).toEqual(['label_original', 'radio_label']);
			expect(Object.values(module.COIN_STATUS_CLASSES)).toEqual(['label_original', 'label_copy']);
		});
	});
}

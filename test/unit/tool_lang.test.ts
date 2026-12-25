/**
 * R3 gate: tool_lang / tool_lang_multi automatic_translation. The read→translate
 * item logic is verified with a STUB provider (the plan's external-engine gate);
 * quota/failure short-circuits are checked; both modules load and share the core.
 * The real Babel HTTP call + the DB write drive are ledgered (external engine).
 */
// Migrated to the generic `test` TLD 2026-08-19: the translated component is an opaque
// input_text tipo, so it now names the generic `test52`.

import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { readTranslationCatalog } from '../../scripts/lib/ai_model_register.ts';
import { isDedaloError } from '../../src/core/errors/index.ts';
import { pinnedRevision } from '../../src/core/model_store/model_pins.ts';
import { runWithRequestLangs } from '../../src/core/resolve/request_lang.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { getLoadedTool } from '../../src/core/tools/loader.ts';
import { buildToolElementContext } from '../../src/core/tools/registry.ts';
import {
	babelDirection,
	resolveTranslationProvider,
	resolveTranslatorConfig,
	runAutomaticTranslation,
	type TranslationProvider,
	translateItems,
} from '../../src/core/tools/translation.ts';
import { mustGet } from '../helpers/assert.ts';
import { FakeNode, fakeElement, serveToolClient } from '../helpers/served_tool_client.ts';

const SUPERUSER: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
const NO_ACCESS: Principal = { userId: 999999, isGlobalAdmin: false, isDeveloper: false };

const cfg = { uri: 'https://tr.example.org', key: 'k', sourceLang: 'lg-eng', targetLang: 'lg-spa' };

/** A stub that upper-cases + tags each text so we can assert per-item mapping. */
const upperStub: TranslationProvider = async (req) => ({
	ok: true,
	text: `[${req.text.toUpperCase()}]`,
	msg: 'ok',
});

describe('translateItems (stub provider)', () => {
	test('maps each source item value → target-lang item, preserving order', async () => {
		const out = await translateItems(
			[
				{ value: 'cat', lang: 'lg-eng' },
				{ value: 'dog', lang: 'lg-eng' },
			],
			upperStub,
			cfg,
		);
		expect(out.error).toBeNull();
		expect(out.items).toEqual([
			{ value: '[CAT]', lang: 'lg-spa' },
			{ value: '[DOG]', lang: 'lg-spa' },
		]);
	});

	test('a target item keeps its SOURCE item id (item N translated is item N); no id is invented', async () => {
		const out = await translateItems(
			[
				{ id: 1, value: 'cat', lang: 'lg-eng' },
				{ value: 'dog', lang: 'lg-eng' },
			],
			upperStub,
			cfg,
		);
		expect(out.items).toEqual([
			{ id: 1, value: '[CAT]', lang: 'lg-spa' },
			{ value: '[DOG]', lang: 'lg-spa' },
		]);
		expect('id' in (out.items[1] ?? {})).toBe(false);
	});

	test('provider failure short-circuits with the error', async () => {
		const failStub: TranslationProvider = async () => ({ ok: false, msg: 'boom' });
		const out = await translateItems([{ value: 'x' }], failStub, cfg);
		expect(out).toEqual({ items: [], error: 'boom' });
	});

	test('an EMPTY result for a source with text is refused (unsupported pair); a blank source is not', async () => {
		const emptyStub: TranslationProvider = async () => ({ ok: true, text: ' <p></p> ', msg: 'ok' });
		const out = await translateItems([{ value: '<p>Visto MAN</p>' }], emptyStub, cfg);
		expect(out.items).toEqual([]);
		expect(out.emptyResult).toBe(true);
		const blank = await translateItems([{ value: '<p> </p>' }], emptyStub, cfg);
		expect(blank.error).toBeNull();
		expect(blank.items).toHaveLength(1);
	});

	test('quota-exceeded result is treated as an error (never persisted)', async () => {
		const quotaStub: TranslationProvider = async () => ({
			ok: true,
			text: 'Sorry. Quota exceeded today',
			msg: 'ok',
		});
		const out = await translateItems([{ value: 'x' }], quotaStub, cfg);
		expect(out.error).toBe('Sorry. Quota exceeded');
	});
});

describe('translation helpers', () => {
	// The golden moved on 2026-08: this used to expect 'spa-eng' (a whole-ISO-code
	// join). The ORACLE is babel::get_babel_direction —
	// tools/tool_lang/translators/class.babel.php:190-201 — which does
	// `substr($lang, 3, 2)`, i.e. the FIRST TWO letters of the ISO code, so
	// ('lg-spa','lg-eng') → 'sp-en' (Apertium mode names). 'spa-eng' names a mode
	// the box does not have, which is how the `Error: Mode …` bodies audit §5.6
	// found written over target-language slots were produced. Exhaustive cases
	// (malformed lang, German as TARGET) live in translation_pipeline_native.test.ts.
	test('babelDirection takes the first TWO letters of each ISO code (PHP substr 3,2)', () => {
		expect(babelDirection('lg-spa', 'lg-eng')).toBe('sp-en');
	});
	test('babelDirection: the German SOURCE exception keeps the full three-letter codes', () => {
		// class.babel.php:194-199 — 'lg-deu' source → 'deu'; the target is
		// reassigned to 'eng' ONLY when it is English, else generic extraction.
		expect(babelDirection('lg-deu', 'lg-eng')).toBe('deu-eng');
		expect(babelDirection('lg-deu', 'lg-spa')).toBe('deu-sp');
	});
	test('resolveTranslationProvider: babel default, browser/google rejected', () => {
		expect(resolveTranslationProvider('babel').provider).not.toBeNull();
		expect(resolveTranslationProvider('browser_transformer').provider).toBeNull();
		expect(resolveTranslationProvider('google_translation').error).toContain('not implemented');
	});
	test('every server engine the register offers can translate: none is always refused (RDA-1231)', () => {
		const { misc } = JSON.parse(
			readFileSync(resolve(import.meta.dir, '../../tools/tool_lang/register.json'), 'utf8'),
		) as {
			misc: Record<
				string,
				{ value: { translator_engine: { value: { name: string; type: string }[] } } }[]
			>;
		};
		for (const slot of ['dd999', 'dd1633']) {
			const servers = (misc[slot]?.[0]?.value.translator_engine.value ?? []).filter(
				(engine) => engine.type === 'server',
			);
			expect(servers.length).toBeGreaterThan(0);
			for (const { name } of servers)
				expect(resolveTranslationProvider(name).provider, `${slot} ${name}`).not.toBeNull();
		}
	});
	test('resolveTranslatorConfig finds the engine entry by name', () => {
		const toolConfig = {
			config: { translator_config: { value: [{ name: 'babel', uri: 'u', key: 'k' }] } },
		};
		expect(resolveTranslatorConfig(toolConfig, 'babel')).toEqual({ uri: 'u', key: 'k' });
		expect(resolveTranslatorConfig(toolConfig, 'missing')).toBeNull();
		expect(resolveTranslatorConfig({}, 'babel')).toBeNull();
	});
});

describe('runAutomaticTranslation — gates and loud failures', () => {
	/**
	 * The DedaloError a run threw, or null when it returned an envelope. P1 error
	 * sweep: every gate here REFUSES BY THROWING a registered code (the tool
	 * dispatch chokepoint converts it), so the assertions are on the CODE.
	 */
	async function refusalOf(
		run: () => Promise<unknown>,
	): Promise<{ code: string; message: string; publicMessage?: string } | null> {
		try {
			await run();
			return null;
		} catch (error) {
			return isDedaloError(error)
				? { code: error.code, message: error.message, publicMessage: error.publicMessage }
				: null;
		}
	}

	const options = {
		component_tipo: 'test52',
		section_tipo: 'test2',
		section_id: 905301,
		source_lang: 'lg-eng',
		target_lang: 'lg-spa',
	};

	test('missing required parameters are refused', async () => {
		for (const bad of [{ target_lang: '' }, { component_tipo: '' }, { section_tipo: '' }]) {
			const refusal = await refusalOf(() =>
				runAutomaticTranslation(
					{ options: { ...options, ...bad }, userId: -1, principal: SUPERUSER },
					'tool_lang',
				),
			);
			expect(refusal?.code).toBe('request.invalid_options');
			// request.invalid_options is public-disclosure: the sentence reaches the wire.
			expect(refusal?.publicMessage).toContain('Missing required parameters');
		}
	});

	test('an ungranted caller is refused outright', async () => {
		const refusal = await refusalOf(() =>
			runAutomaticTranslation({ options, userId: 999999, principal: NO_ACCESS }, 'tool_lang'),
		);
		expect(refusal?.code).toBe('perm.denied');
	});

	// The (section_tipo, component_tipo) WRITE PAIR — the half PHP asserted and the
	// port once dropped — is the WRITE DOOR's (closure Step 3 req 10): it is driven
	// with REAL identities, no mock, by authz_door_matrix_native's
	// tool:tool_lang:automatic_translation cells (NO_COMPONENT, READ_COMPONENT,
	// DD1725 — refused ON the component), not here.
	test('a malformed record id is a grammar refusal, never record 0 (the write door)', async () => {
		for (const section_id of [undefined, 1.5, 'abc']) {
			const refusal = await refusalOf(() =>
				runAutomaticTranslation(
					{ options: { ...options, section_id }, userId: -1, principal: SUPERUSER },
					'tool_lang',
				),
			);
			expect(refusal?.code).toBe('request.invalid');
		}
	});

	test('a client-side-only or unimplemented engine FAILS LOUDLY (never empty output)', async () => {
		for (const [translator, fragment] of [
			['browser_transformer', 'client-side only'],
			['google_translation', 'not implemented'],
		] as const) {
			const refusal = await refusalOf(() =>
				runAutomaticTranslation(
					{ options: { ...options, translator }, userId: -1, principal: SUPERUSER },
					'tool_lang',
				),
			);
			expect(refusal?.code).toBe('request.invalid_options');
			expect(refusal?.publicMessage).toContain(fragment);
		}
	});

	test('an unconfigured backend is reported, never silently skipped', async () => {
		// Either the install has no translator_config for this engine (the
		// common case → the explicit config error) or it has one and the run
		// stops at the empty source slice — never a fabricated translation.
		const outcome = await runAutomaticTranslation(
			{ options: { ...options, translator: 'babel' }, userId: -1, principal: SUPERUSER },
			'tool_lang',
		).then(
			(envelope) => ({ envelope, error: null as unknown }),
			(error: unknown) => ({ envelope: null, error }),
		);
		if (outcome.envelope === null) {
			expect(isDedaloError(outcome.error)).toBe(true);
			expect((outcome.error as { code: string }).code).toBe('translation.not_configured');
			expect(String((outcome.error as Error).message)).toContain('Translator config');
		} else {
			expect(outcome.envelope.msg).toBe('Ignored empty result. Nothing is saved!');
			expect(outcome.envelope.count).toBe(0);
		}
	});
});

/**
 * C54 LIFTED (2026-11-22; owner 2026-11-13, T1-P01 16a/16b): tool_lang_multi is
 * served tool_lang's client config (configFrom, RATIFIED) WHOLE — the
 * `type:'browser'` translator engine, hidden from translate-all "until the
 * translategemma revision is pinned", is served again now that it is. Measured
 * on the SERVED element context — the one thing the client reads
 * (render_tool_lang_multi.js `context.config.translator_engine.value`). The
 * lift is bound to its recorded condition: the gate also asserts that every
 * model of the served browser engine's catalogue, translategemma included, is
 * pinned — so the engine cannot be served to translate-all against unpinned
 * models. tool_lang serving a browser engine at all is the positive control: a
 * run where tool_lang served none would prove nothing, and fails here.
 */
describe('tool_lang_multi context serves the browser engine (C54 lifted)', () => {
	type Engine = { name: string; type: string; models?: { model_id?: string }[] };
	const servedEngines = async (tool: string): Promise<Engine[]> => {
		const context = await runWithRequestLangs(
			{ applicationLang: 'lg-eng', dataLang: 'lg-eng' },
			() => buildToolElementContext(tool),
		);
		expect(context).not.toBeNull();
		const config = (context as { config?: Record<string, unknown> }).config;
		expect(config).toBeDefined();
		const engine = (config as Record<string, unknown>).translator_engine as { value: Engine[] };
		expect(Array.isArray(engine?.value)).toBe(true);
		return engine.value;
	};

	test('tool_lang serves every engine, browser included (positive control)', async () => {
		const engines = await servedEngines('tool_lang');
		expect(engines.some((e) => e.type === 'browser')).toBe(true);
		expect(engines.some((e) => e.type === 'server')).toBe(true);
	});

	test("tool_lang_multi serves tool_lang's engines WITH the browser one; the whole config is identical", async () => {
		const lang = await servedEngines('tool_lang');
		const multi = await servedEngines('tool_lang_multi');
		expect(multi.some((e) => e.type === 'browser')).toBe(true);
		expect(multi).toEqual(lang);
		const configOf = async (tool: string): Promise<Record<string, unknown>> =>
			(
				(await runWithRequestLangs({ applicationLang: 'lg-eng', dataLang: 'lg-eng' }, () =>
					buildToolElementContext(tool),
				)) as { config: Record<string, unknown> }
			).config;
		expect(await configOf('tool_lang_multi')).toEqual(await configOf('tool_lang'));
	});

	test("the lift's condition holds: translategemma and every catalogue translator are pinned", async () => {
		// The SHIPPED catalogue (tools/tool_lang/register.json, what an install
		// registers): translategemma is in it and every translator is pinned.
		const translators = readTranslationCatalog();
		expect(translators.map((entry) => entry.id)).toContain(
			'onnx-community/translategemma-text-4b-it-ONNX',
		);
		for (const entry of translators) expect(pinnedRevision(entry.id), entry.id).not.toBeNull();
		// And whatever catalogue the SERVED engine carries (a registry imported
		// before 2026-11-22 carries none): every model it names is pinned — a
		// templated id through its recorded expansion.
		const browser = (await servedEngines('tool_lang_multi')).filter((e) => e.type === 'browser');
		for (const model of browser.flatMap((engine) => engine.models ?? [])) {
			const id = String(model.model_id);
			const concrete = /\{src\}|\{tgt\}/.test(id)
				? translators.filter((entry) => entry.template === id).map((entry) => entry.id)
				: [id];
			expect(concrete.length, `${id}: no pinned model`).toBeGreaterThan(0);
			for (const entry of concrete) expect(pinnedRevision(entry), entry).not.toBeNull();
		}
	});
});

describe('tool_lang / tool_lang_multi modules', () => {
	test('both load with the automatic_translation action', async () => {
		for (const name of ['tool_lang', 'tool_lang_multi']) {
			const loaded = await getLoadedTool(name);
			expect(loaded).not.toBeNull();
			expect(Object.keys(loaded!.module.apiActions)).toEqual(['automatic_translation']);
			expect(
				mustGet(loaded!.module.apiActions.automatic_translation, 'automatic_translation')
					.permission,
			).toBeNull();
		}
	});
});

/**
 * REGRESSION GATE (2026-07-28): resolveTranslatorConfig must read the shape
 * getToolConfig ACTUALLY emits.
 *
 * getToolConfig resolves options FLAT (one key per option), so `tool_lang`'s
 * config comes back as {info, translator_config, translator_engine} with NO
 * `.config` wrapper. The resolver read `toolConfig.config.translator_config.value`
 * — a shape no DB record, no register.json and no caller ever produces — so it
 * returned null for every engine and EVERY automatic_translation request failed
 * with "Translator config (uri/key) is not defined". The pre-existing tests fed
 * the nested shape by hand, so they stayed green while the feature was dead.
 * This is the identical bug that was fixed one function over in
 * transcription_asr.ts; the fix mirrors it (flat first, nested tolerated).
 */
describe('resolveTranslatorConfig reads the real getToolConfig shape', () => {
	const entry = { name: 'babel', uri: 'https://tr.example.org', key: 'k' };

	test('the FLAT shape getToolConfig emits resolves', () => {
		expect(resolveTranslatorConfig({ translator_config: [entry] }, 'babel')).toEqual({
			uri: entry.uri,
			key: entry.key,
		});
	});

	test('an un-unwrapped {value:[…]} under the flat key resolves', () => {
		expect(resolveTranslatorConfig({ translator_config: { value: [entry] } }, 'babel')).toEqual({
			uri: entry.uri,
			key: entry.key,
		});
	});

	test('the legacy nested shape still resolves (tolerated, not required)', () => {
		expect(
			resolveTranslatorConfig({ config: { translator_config: { value: [entry] } } }, 'babel'),
		).toEqual({ uri: entry.uri, key: entry.key });
	});

	test('an unknown engine is still null', () => {
		expect(resolveTranslatorConfig({ translator_config: [entry] }, 'google')).toBeNull();
	});
});

/**
 * THE TWO PANELS, over fake nodes: the tools' own render and request code, with the page's
 * `ui` and the server's answers stood in.
 */
describe('one translation at a time, and an honest account of it (RDA-1488, RDA-1325)', () => {
	type Message = { text: string; type: string };
	const messages: Message[] = [];
	/** The server requests waiting for an answer, by target language. */
	const waiting: { lang: string; answer: (body: unknown) => void }[] = [];
	const ui = {
		create_dom_element: fakeElement,
		build_select_lang: (options: { selected: string }) => fakeElement({ value: options.selected }),
		show_message: (_node: unknown, text: string, type: string) => messages.push({ text, type }),
		load_item_with_spinner: async (options: {
			container: FakeNode;
			callback: () => Promise<FakeNode>;
		}) => options.container.appendChild(await options.callback()),
		tool: {
			build_content_data: () => new FakeNode(),
			build_wrapper_edit: async (_self: unknown, items: { content_data: FakeNode }) =>
				items.content_data,
		},
	};
	const served = serveToolClient(
		['tool_lang', 'tool_lang_multi'],
		{
			ui,
			tool_common: class {},
			common: class {},
			create_source: () => ({}),
			clone: structuredClone,
			report_record_write: (_component: unknown, write: () => unknown) => write(),
			error_text: (error: { code: string }) => error.code,
			instance_scope: () => ({ add: () => () => {} }),
			data_manager: {
				set_local_db_data: () => {},
				get_local_db_data: async () => null,
				request: (options: { body: { options: { target_lang: string } } }) =>
					new Promise((resolve) => {
						waiting.push({ lang: options.body.options.target_lang, answer: resolve });
					}),
			},
		},
		['core/common/js/api_error.js'],
	);
	// biome-ignore lint/suspicious/noExplicitAny: the browser globals the modules read
	const page = globalThis as any;
	const KEYS = [
		'DocumentFragment',
		'SHOW_DEBUG',
		'SHOW_DEVELOPER',
		'get_label',
		'confirm',
		'window',
	];
	const before = KEYS.map((key) => [key, page[key]] as const);
	Object.assign(page, {
		DocumentFragment: FakeNode,
		SHOW_DEBUG: false,
		SHOW_DEVELOPER: false,
		get_label: {},
		confirm: () => true,
		// too narrow for the panes' drag handle
		window: { innerWidth: 0 },
	});
	afterAll(() => {
		for (const [key, value] of before) page[key] = value;
		rmSync(served.root, { recursive: true, force: true });
	});

	const component = (lang: string, text: string) => ({
		tipo: 'test52',
		section_tipo: 'test2',
		section_id: '1',
		lang,
		context: { render_class: 'text' },
		show_interface: {},
		data: { entries: text === '' ? [] : [{ id: 1, value: text }] },
		saves: 0,
		async save() {
			this.saves++;
			return { ok: true };
		},
		refresh: async () => true,
		async render() {
			const node = new FakeNode();
			node.appendChild(fakeElement({ class_name: 'buttons_fold' }));
			return node;
		},
	});
	const context = {
		config: { translator_engine: { value: [{ name: 'babel', label: 'Babel', type: 'server' }] } },
	};
	const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
	const done = (count: number) => ({ ok: true, data: true, msg: '', count });

	/** tool_lang's panel, built whole. */
	async function openToolLang() {
		const { tool_lang } = await served.load('tools/tool_lang/js/tool_lang.js');
		const self = Object.assign(new tool_lang(), {
			context,
			langs: [],
			source_lang: 'lg-eng',
			target_lang: 'lg-spa',
			main_element: component('lg-eng', 'cat'),
			target_component: component('lg-spa', ''),
			ar_instances: [],
			get_tool_label: () => null,
		});
		const root: FakeNode = await self.edit({ render_level: 'content' });
		self.translator_engine_select.value = 'babel';
		return {
			self,
			translate: mustGet(root.querySelector('.button_automatic_translation'), 'translate'),
			copy: mustGet(root.querySelector('.copy_to_target'), 'copy'),
			panels: mustGet(root.querySelector('.components_container'), 'panels'),
		};
	}

	test('tool_lang: a second click starts nothing, and copy waits, until the run ends', async () => {
		const { self, translate, copy, panels } = await openToolLang();
		await translate.fire('click');
		await translate.fire('click');
		await copy.fire('click');
		expect(waiting.map((item) => item.lang)).toEqual(['lg-spa']);
		expect(self.target_component.saves).toBe(0);
		expect([translate.disabled, copy.disabled, panels.inert]).toEqual([true, true, true]);
		waiting.pop()?.answer(done(1));
		await settle();
		expect([translate.disabled, copy.disabled, panels.inert]).toEqual([false, false, false]);
		expect(messages.splice(0)).toEqual([{ text: 'Translation completed', type: 'ok' }]);
		await copy.fire('click');
		expect(self.target_component.saves).toBe(1);
		await translate.fire('click');
		expect(waiting.length).toBe(1);
		waiting.pop()?.answer(done(0));
		await settle();
		const [empty] = messages.splice(0);
		expect(empty?.type).toBe('warning');
		expect(empty?.text).toContain('no text to translate. Nothing was saved');
	});

	/** tool_lang_multi with its slots loaded. */
	async function openMulti() {
		const { tool_lang_multi } = await served.load('tools/tool_lang_multi/js/tool_lang_multi.js');
		const { create_target_component } = await served.load(
			'tools/tool_lang_multi/js/render_tool_lang_multi.js',
		);
		const texts: Record<string, string> = { 'lg-eng': 'cat', 'lg-spa': '', 'lg-fra': '' };
		const self = Object.assign(new tool_lang_multi(), {
			context,
			lang: 'lg-eng',
			langs: Object.keys(texts).map((value) => ({ value, label: value })),
			lang_components: {},
			lang_containers: {},
			main_element: component('lg-eng', 'cat'),
			ar_instances: [],
			get_tool_label: () => null,
			get_component: async (lang: string) => component(lang, texts[lang] ?? ''),
			translator_engine_select: { value: 'babel' },
		});
		const button: Record<string, FakeNode> = {};
		for (const lang of self.langs) {
			const slot: FakeNode = create_target_component(lang, self);
			await settle();
			button[lang.value] = mustGet(slot.querySelector('.button.lang'), lang.value);
		}
		return { self, button };
	}

	test('tool_lang_multi: one run at a time into a language, from its button or from "all"', async () => {
		const { self, button } = await openMulti();
		const own = [button['lg-spa']?.fire('click'), button['lg-spa']?.fire('click')];
		const all = self.automatic_translation_all({ event: { altKey: true } });
		const late = button['lg-fra']?.fire('click');
		await settle();
		expect(waiting.map((item) => item.lang)).toEqual(['lg-spa', 'lg-fra']);
		for (const item of waiting.splice(0)) item.answer(done(1));
		await Promise.all([...own, late]);
		expect((await all).map((item: { lang: string; ok: boolean }) => [item.lang, item.ok])).toEqual([
			['lg-fra', true],
		]);
		// free again
		const again = button['lg-fra']?.fire('click');
		await settle();
		expect(waiting.map((item) => item.lang)).toEqual(['lg-fra']);
		waiting.pop()?.answer(done(1));
		await again;
	});

	test('tool_lang_multi: a language with nothing saved is not counted as translated', async () => {
		const { self } = await openMulti();
		const all = self.automatic_translation_all({ event: { altKey: true } });
		await settle();
		for (const [i, item] of waiting.splice(0).entries()) item.answer(done(i));
		expect((await all).map((item: { ok: boolean }) => item.ok)).toEqual([false, true]);
	});

	test('a plain-text value in angle brackets is text, markup alone in an html one is not', async () => {
		const { is_component_empty } = await served.load(
			'tools/tool_lang_multi/js/render_tool_lang_multi.js',
		);
		const holding = (render_class: string, value: string) => ({
			context: { render_class },
			data: { entries: [{ id: 1, value }] },
		});
		expect(is_component_empty(holding('text', '<Traianus>'))).toBe(false);
		expect(is_component_empty(holding('html', '<p></p>'))).toBe(true);
	});
});

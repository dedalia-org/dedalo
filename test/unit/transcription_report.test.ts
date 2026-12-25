/**
 * FAILURE CLASSIFIER GATE.
 *
 * The engine's failures reach the user as runtime strings from onnxruntime and
 * the Web Audio API — "Can't create a session. ERROR_CODE: 7, ERROR_MESSAGE:
 * Failed to load model because protobuf parsing failed." is a real one, observed
 * live. This maps each to a cause and a remedy the archivist can act on. The
 * load-bearing case is the LAST one: an unrecognised failure must still produce a
 * complete report carrying the raw text, because silence is the defect this whole
 * change exists to remove.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import {
	build_report,
	classify_failure,
	installed_answer,
	MODEL_STATES,
	model_state_of,
	models_of_engine,
	server_answered,
	verify_outcome,
} from '../../tools/tool_transcription/js/transcription_report.js';
import {
	FakeNode,
	fakeElement,
	type ServedToolClient,
	serveToolClient,
} from '../helpers/served_tool_client.ts';

describe('classify_failure maps runtime strings to remedies', () => {
	test('the ONNX protobuf failure names a damaged model', () => {
		const report = classify_failure(
			"Can't create a session. ERROR_CODE: 7, ERROR_MESSAGE: Failed to load model because protobuf parsing failed.",
			{ phase: 'model', model: 'onnx-community/whisper-large-v3-turbo-ONNX' },
		);
		expect(report.key).toBe('model_damaged');
		expect(report.phase).toBe('model');
		expect(report.action_key).toBe('action_repair_model');
		expect(report.detail).toContain('ERROR_CODE: 7');
	});

	test('a missing file names an uninstalled model', () => {
		expect(classify_failure('Could not locate file: "…/config.json"', {}).key).toBe(
			'model_missing',
		);
		expect(classify_failure('failed with status code 404', {}).key).toBe('model_missing');
	});

	test('memory exhaustion names the size of the job', () => {
		expect(classify_failure('Failed to allocate 2147483648 bytes', {}).key).toBe('out_of_memory');
		expect(classify_failure('WebAssembly.Memory(): out of memory', {}).key).toBe('out_of_memory');
	});

	test('a lost GPU offers the CPU', () => {
		const report = classify_failure('Device was lost while running the pipeline', {});
		expect(report.key).toBe('device_lost');
		expect(report.action_key).toBe('action_retry_cpu');
	});

	test('missing cross-origin isolation is an administrator problem', () => {
		expect(classify_failure('SharedArrayBuffer is not defined', {}).key).toBe('not_isolated');
	});

	test('audio decoding failures blame the recording, not the model', () => {
		expect(classify_failure('Unable to decode audio data', {}).key).toBe('audio_undecodable');
	});

	test('a bare AudioContext.createBuffer failure is audio, not a lost GPU device', () => {
		const report = classify_failure(
			"Failed to execute 'createBuffer' on 'BaseAudioContext': invalid number of channels",
			{},
		);
		expect(report.key).toBe('audio_undecodable');
	});

	test('an UNRECOGNISED failure still yields a complete report with the raw text', () => {
		const report = classify_failure('kaboom 0x8007000E', { phase: 'transcribe' });
		expect(report.key).toBe('unknown');
		expect(report.severity).toBe('error');
		expect(report.phase).toBe('transcribe');
		expect(report.detail).toContain('kaboom 0x8007000E');
	});

	test('an empty message never yields an empty report', () => {
		const report = classify_failure('', {});
		expect(report.key).toBe('unknown');
		expect(report.detail.length).toBeGreaterThan(0);
	});
});

/**
 * MODEL STATE TABLE GATE.
 *
 * MODEL_STATES is read by TWO call sites — the readiness line (before the button is
 * pressed) and the run's own refusal (after it is). They used to hold separate
 * opinions, and the refusal was the one that lied: a DAMAGED model is absent from
 * the server's `installed` list exactly like a missing one, so it was announced as
 * "not installed" and answered with a Download the server short-circuits as "already
 * installed" — the files ARE there, just broken. That is the one failure this whole
 * piece of work exists to fix, so the mapping is pinned here rather than trusted to
 * stay in step in two places.
 */
describe('MODEL_STATES — one table, two call sites', () => {
	test('damaged and incomplete are REPAIRED, never re-downloaded', () => {
		// the defect in one line: both are present-but-broken, and a download is a
		// no-op on them
		for (const state of ['damaged', 'incomplete'] as const) {
			expect(MODEL_STATES[state].action_key).toBe('action_repair_model');
			expect(MODEL_STATES[state].message_key).toBe('error_model_damaged');
			expect(MODEL_STATES[state].cause_key).toBe('cause_model_damaged');
			expect(MODEL_STATES[state].usable).toBe(false);
		}
	});

	test('missing is the only state that offers a download', () => {
		expect(MODEL_STATES.missing.action_key).toBe('action_download_model');
		expect(MODEL_STATES.missing.message_key).toBe('error_model_missing');
		expect(MODEL_STATES.missing.cause_key).toBe('cause_model_missing');
		expect(MODEL_STATES.missing.usable).toBe(false);

		const downloadable = Object.keys(MODEL_STATES).filter(
			(state) =>
				MODEL_STATES[state as keyof typeof MODEL_STATES].action_key === 'action_download_model',
		);
		expect(downloadable).toEqual(['missing']);
	});

	test('ready and unverified both RUN — an unverified store is the normal one', () => {
		// every install seeded before the per-file verification existed reports
		// `unverified`; refusing those would break the tool for its whole user base
		expect(MODEL_STATES.ready.usable).toBe(true);
		expect(MODEL_STATES.unverified.usable).toBe(true);
		expect(MODEL_STATES.ready.action_key).toBeNull();
		// the ONLY route to the verification action in the whole UI
		expect(MODEL_STATES.unverified.action_key).toBe('action_verify_model');

		const runnable = Object.keys(MODEL_STATES).filter(
			(state) => MODEL_STATES[state as keyof typeof MODEL_STATES].usable,
		);
		expect(runnable.sort()).toEqual(['ready', 'unverified']);
	});

	test('every state names a label key for its own word', () => {
		for (const [state, info] of Object.entries(MODEL_STATES)) {
			expect(info.state_key).toBe(`state_${state}`);
		}
	});

	test('an unusable state always carries the words to explain itself', () => {
		for (const info of Object.values(MODEL_STATES)) {
			if (info.usable) continue;
			// a refusal with no message and no remedy is the silence being removed
			expect(typeof info.message_key).toBe('string');
			expect(typeof info.cause_key).toBe('string');
			expect(typeof info.action_key).toBe('string');
		}
	});
});

describe('model_state_of — null is "not answered", never "at fault"', () => {
	const models = [
		{ name: 'onnx-community/whisper-small-ONNX', state: 'ready' },
		{ name: 'onnx-community/whisper-large-v3-turbo-ONNX', state: 'damaged' },
	];

	test('it reads the state of the named model', () => {
		expect(model_state_of(models, 'onnx-community/whisper-small-ONNX')).toBe('ready');
		expect(model_state_of(models, 'onnx-community/whisper-large-v3-turbo-ONNX')).toBe('damaged');
	});

	test('NO models array (an older server) is null, so the caller keeps its coarse message', () => {
		// the compatibility case: a server predating the per-file verification sends
		// no `models` at all. Inventing a verdict here would refuse runs that work.
		expect(model_state_of(undefined, 'onnx-community/whisper-small-ONNX')).toBeNull();
		expect(model_state_of(null, 'onnx-community/whisper-small-ONNX')).toBeNull();
		expect(model_state_of([], 'onnx-community/whisper-small-ONNX')).toBeNull();
	});

	test('a model absent from the answer is null, not a fault', () => {
		expect(model_state_of(models, 'onnx-community/whisper-medium-ONNX')).toBeNull();
	});

	test('a malformed entry is null rather than a bogus state', () => {
		expect(model_state_of([{ name: 'x' }], 'x')).toBeNull();
		expect(model_state_of([{ name: 'x', state: '' }], 'x')).toBeNull();
		expect(model_state_of([null, undefined, { name: 'x', state: 'ready' }], 'x')).toBe('ready');
	});

	test('no name asked, nothing answered', () => {
		expect(model_state_of(models, null)).toBeNull();
		expect(model_state_of(models, '')).toBeNull();
	});

	/**
	 * The load-bearing case, and the reason this returns a bare string: these states
	 * cross a WIRE. A server one version ahead sends a word this build has not
	 * learned, and flattening it to null made the readiness line render NOTHING —
	 * the exact silence the status panel exists to end. It comes back verbatim so
	 * the caller can show the server's own word with no remedy attached.
	 */
	test('an UNKNOWN state does not vanish — it comes back verbatim', () => {
		expect(model_state_of([{ name: 'x', state: 'quarantined' }], 'x')).toBe('quarantined');
		// and the caller's lookup misses, which is how it knows not to interpret it
		expect(MODEL_STATES['quarantined' as keyof typeof MODEL_STATES]).toBeUndefined();
	});
});

describe('build_report normalizes', () => {
	test('missing fields become empty strings, never undefined in the DOM', () => {
		const report = build_report({ phase: 'audio', severity: 'warning', message: 'x' });
		expect(report).toEqual({
			phase: 'audio',
			severity: 'warning',
			message: 'x',
			cause: '',
			action: '',
			detail: '',
		});
	});

	test('an unknown phase or severity falls back rather than rendering garbage', () => {
		const report = build_report({ phase: 'nonsense', severity: 'nonsense', message: 'x' });
		expect(report.phase).toBe('transcribe');
		expect(report.severity).toBe('error');
	});
});

/**
 * THE CLIENT HALF of the degraded-answer contract (the server half lives in
 * tool_transcription.test.ts). ABSENT ≠ EMPTY, and getting it backwards is how a
 * momentary database error told every archivist their model was not installed
 * and handed them a Download the server then refused.
 */
describe('absent is UNKNOWN, empty is NONE', () => {
	test('an absent `installed` cannot answer for any model', () => {
		expect(installed_answer({ store_ready: true }, 'whisper')).toBe('unknown');
		expect(installed_answer(null, 'whisper')).toBe('unknown');
	});

	test('an EMPTY `installed` is a real answer: this model is not installed', () => {
		expect(installed_answer({ installed: [] }, 'whisper')).toBe('no');
	});

	test('a listed model is installed; an unlisted one is not', () => {
		expect(installed_answer({ installed: ['whisper'] }, 'whisper')).toBe('yes');
		expect(installed_answer({ installed: ['other'] }, 'whisper')).toBe('no');
	});

	test('server_answered separates "did not say" from "said nothing is there"', () => {
		// diarization null = this install declares no speaker detection (an answer).
		expect(server_answered({ diarization: null }, 'diarization')).toBe(true);
		expect(server_answered({ diarization: { name: 'x' } }, 'diarization')).toBe(true);
		// absent = cannot tell.
		expect(server_answered({}, 'diarization')).toBe(false);
		expect(server_answered(null, 'diarization')).toBe(false);
		// and the same rule for the two model fields.
		expect(server_answered({ models: [] }, 'models')).toBe(true);
		expect(server_answered({ installed: [] }, 'models')).toBe(false);
	});
});

describe('verify_outcome — the worst finding is the one said', () => {
	const clean = { state: 'ready', checked: 3, quarantined: [], unreadable: [], unverifiable: [] };
	test.each([
		[clean, 'success', 'verify_ok', null, []],
		[
			{ ...clean, state: 'damaged', quarantined: ['a'], unreadable: ['b'] },
			'error',
			'verify_set_aside',
			'action_repair_model',
			['a'],
		],
		[
			{ ...clean, state: 'incomplete', unreadable: ['b'] },
			'warning',
			'verify_unreadable',
			null,
			['b'],
		],
		[{ ...clean, state: 'incomplete' }, 'error', 'state_incomplete', 'action_repair_model', []],
		[
			{ ...clean, state: 'unverified', unverifiable: ['c'] },
			'warning',
			'verify_unpinned',
			null,
			['c'],
		],
		// an answer without a verdict is not "correct"
		[null, 'error', 'verify_failed', null, []],
		[{ quarantined: [] }, 'error', 'verify_failed', null, []],
	] as const)('%j → %s %s', (data, severity, message_key, action_key, files) => {
		const outcome = verify_outcome(data);
		expect(outcome).toMatchObject({ severity, message_key, action_key, files: [...files] });
		expect(outcome.message).not.toBe('');
	});
});

test('models_of_engine: a model and an engine that state no kind are browser ones', () => {
	const entries = [{ name: 'a' }, { name: 'b', tier: 'browser' }, { name: 'c', tier: 'server' }];
	const names = (engine?: { type?: string }) =>
		models_of_engine(entries, engine).map(({ name }) => name);
	expect(names({ type: 'browser' })).toEqual(['a', 'b']);
	expect(names({})).toEqual(['a', 'b']);
	expect(names(undefined)).toEqual(['a', 'b']);
	expect(names({ type: 'server' })).toEqual(['c']);
	expect(models_of_engine(undefined, {})).toEqual([]);
});

/**
 * THE SETTINGS OF THE AUTOMATIC TRANSCRIPTION, RUN: the tool's real modules over a stand-in
 * page. RDA-1423 — the picker lists the models of the chosen engine. RDA-1463 — the check of
 * the model files, which three texts send an administrator to, is really offered.
 */
describe('the settings panel, from its controls', () => {
	/** A select: its value is one of its options' or ''. */
	class SelectNode extends FakeNode {
		private chosen = '';
		constructor() {
			super();
			Object.defineProperty(this, 'value', {
				get: () => this.chosen || String(this.children[0]?.value ?? ''),
				set: (value: unknown) => {
					this.chosen = this.children.some((option) => option.value === value) ? String(value) : '';
				},
			});
		}
		get options(): FakeNode[] {
			return this.children;
		}
		override replaceChildren(...children: FakeNode[]): void {
			super.replaceChildren(...children);
			this.chosen = '';
		}
	}
	const element = (options: Record<string, unknown>): FakeNode => {
		if (options.element_type !== 'select') return fakeElement(options);
		const node = new SelectNode();
		(options.parent as FakeNode).appendChild(node);
		return node;
	};

	const globals = globalThis as unknown as Record<string, unknown>;
	const page_globals = { is_global_admin: true, dedalo_data_langs: [] };
	const PAGE = {
		window: { page_globals },
		page_globals,
		get_label: {},
		SHOW_DEBUG: false,
		SHOW_DEVELOPER: false,
	};
	const before = Object.fromEntries(Object.keys(PAGE).map((key) => [key, globals[key]]));
	let served: ServedToolClient;
	let saved: Record<string, unknown> = {};
	const written: { id: string; value: unknown }[] = [];

	beforeAll(() => {
		Object.assign(globals, PAGE);
		served = serveToolClient(
			['tool_transcription'],
			{
				ui: { create_dom_element: element, show_message() {} },
				data_manager: {
					get_local_db_data: async (id: string) => (id in saved ? { value: saved[id] } : null),
					set_local_db_data: async (row: { id: string; value: unknown }) => written.push(row),
				},
				event_manager: { subscribe() {} },
				render_scope_of: () => ({ is_current: () => true }),
				ua: { check_transformers_webgpu: async () => ({ overall: true }) },
				common: function common() {},
				tool_common: function tool_common() {},
			},
			['core/common/js/api_error.js'],
		);
	});
	afterAll(() => {
		Object.assign(globals, before);
		rmSync(served.root, { recursive: true, force: true });
	});

	const ENGINES = [
		{ name: 'here', type: 'browser', label: 'here' },
		{ name: 'box', type: 'server', label: 'box' },
		{ name: 'bare', type: 'server', label: 'bare' },
	];
	const QUALITY = [
		{ name: 'zz/small', label: 'small', tier: 'browser' },
		{ name: 'zz/large', label: 'large' },
		{ name: 'box-large', label: 'box_large', tier: 'server' },
		{ name: 'box-turbo', label: 'box_turbo', tier: 'server' },
	];

	/** The panel, settled. `sources` is what the server says of its store. */
	const panel = async (
		sources: Record<string, unknown>,
		{ quality = QUALITY, verify = {} }: { quality?: typeof QUALITY; verify?: unknown } = {},
	) => {
		const { render_automatic_transcription } = await served.load(
			'tools/tool_transcription/js/render_tool_transcription.js',
		);
		const verified: string[] = [];
		const self: Record<string, unknown> = {
			model: 'tool_transcription',
			context: {
				config: {
					transcriber_engine: { value: ENGINES },
					transcriber_quality: { value: quality, default: 'large' },
				},
			},
			get_tool_label: () => null,
			media_component: { tipo: 'test99', section_tipo: 'test3', section_id: 1 },
			transcription_component: {
				tipo: 'test98',
				section_tipo: 'test3',
				section_id: 1,
				lang: 'lg-spa',
			},
			get_model_sources: async () => ({ ok: true, data: sources }),
			verify_model: async (model: string) => {
				verified.push(model);
				return { ok: true, data: verify };
			},
		};
		const node: FakeNode = render_automatic_transcription({ self });
		await Bun.sleep(5);
		const select = (label: string) => node.querySelector(`.${label}`)?.children[0] as SelectNode;
		const choose = async (picker: SelectNode, value: string) => {
			picker.value = value;
			await picker.fire('change');
			await Bun.sleep(5);
		};
		const engine = select('engine_label');
		const model = select('quality_label');
		return {
			node,
			verified,
			engine,
			model,
			choose,
			listed: () => model.options.map((option) => String(option.value)),
			remedy: () => {
				const button = node.querySelector('.button_download_model') as FakeNode;
				return button.classes.has('hide') ? null : button.dataset.action_key;
			},
		};
	};
	const store = (state: string) => ({
		installed: ['zz/small', 'zz/large'],
		models: [
			{ name: 'zz/small', state: 'ready' },
			{ name: 'zz/large', state },
		],
		diarization: null,
	});

	test('the picker lists the models of the chosen engine, and only those (RDA-1423)', async () => {
		saved = {};
		const { engine, model, choose, listed, remedy, node } = await panel(store('ready'));
		expect(listed()).toEqual(['zz/small', 'zz/large']);
		expect(model.value).toBe('zz/large'); // the configured default
		await choose(engine, 'box');
		expect(listed()).toEqual(['box-large', 'box-turbo']);
		// the box's models are not in this server's store: no state, no remedy for them
		expect(model.options.map((option) => option.text)).toEqual(['box_large', 'box_turbo']);
		expect(remedy()).toBeNull();
		await choose(engine, 'here');
		expect(listed()).toEqual(['zz/small', 'zz/large']);
		expect(node.textContent).not.toContain('This engine has no models');
	});

	test('a server engine without models of its own says so', async () => {
		saved = {};
		const browserOnly = QUALITY.filter((entry) => entry.tier !== 'server');
		const { engine, choose, listed, node } = await panel(store('ready'), { quality: browserOnly });
		await choose(engine, 'bare');
		expect(listed()).toEqual([]);
		expect(node.textContent).toContain('This engine has no models in the tool configuration');
	});

	test('the saved engine and model come back together; a picked model waits for its engine', async () => {
		saved = { transcriber_engine_select: 'box', transcriber_engine_quality: 'box-turbo' };
		const { engine, model, choose, listed } = await panel(store('ready'));
		expect([engine.value, model.value]).toEqual(['box', 'box-turbo']);
		expect(listed()).toEqual(['box-large', 'box-turbo']);
		await choose(engine, 'here');
		expect(model.value).toBe('zz/large');
		await choose(engine, 'box');
		expect(model.value).toBe('box-turbo');
	});

	test.each([
		['ready', null],
		['unverified', 'action_verify_model'],
		['incomplete', 'action_repair_model'],
		['damaged', 'action_repair_model'],
		['missing', 'action_download_model'],
	])(
		'an administrator is offered the remedy of a model that is %s: %s (RDA-1463)',
		async (state, action) => {
			saved = {};
			expect((await panel(store(state))).remedy() ?? null).toBe(action);
		},
	);

	test('the check is offered to an administrator alone, and its answer is said (RDA-1463)', async () => {
		saved = {};
		page_globals.is_global_admin = false;
		expect((await panel(store('unverified'))).remedy()).toBeNull();
		page_globals.is_global_admin = true;

		const verify = {
			state: 'unverified',
			checked: 1,
			quarantined: [],
			unreadable: ['encoder.onnx'],
			unverifiable: [],
			note: '1 file(s) could not be read',
		};
		const { node, verified } = await panel(store('unverified'), { verify });
		const button = node.querySelector('.button_download_model') as FakeNode;
		await button.fire('click');
		await Bun.sleep(5);
		expect(verified).toEqual(['zz/large']);
		expect(node.textContent).toContain('Some model files could not be read');
		expect(node.textContent).toContain('encoder.onnx');
		expect(node.textContent).toContain(verify.note);
		expect(button.classes.has('disable')).toBe(false); // it can be asked again
	});

	test('the unchecked halves of the speaker detection are checked from its field', async () => {
		saved = {};
		const half = (role: string, name: string, state: string) => ({ role, name, state });
		const diarization = {
			name: 'zz/seg',
			models: [half('segmentation', 'zz/seg', 'unverified'), half('embedding', 'zz/emb', 'ready')],
		};
		const { node, verified } = await panel({ ...store('ready'), diarization });
		const button = node.querySelector('.button_verify_speaker_model') as FakeNode;
		expect(button.classes.has('hide')).toBe(false);
		await button.fire('click');
		expect(verified).toEqual(['zz/seg']);
	});
});

describe('a browser run that ends over an edit asks before it replaces it', () => {
	const globals = globalThis as unknown as Record<string, unknown>;
	const before = ['get_label', 'SHOW_DEBUG', 'page_globals'].map(
		(key) => [key, globals[key]] as const,
	);
	let served: ServedToolClient;
	let asked = 0;
	let answer = false;
	type Edited = { data: { changed_data?: unknown[] } };

	beforeAll(() => {
		Object.assign(globals, { get_label: {}, SHOW_DEBUG: false, page_globals: {} });
		served = serveToolClient(
			['tool_transcription'],
			{
				ui: {
					confirm: async () => {
						asked++;
						return answer;
					},
				},
				common: function common() {},
				tool_common: function tool_common() {},
				has_pending_edit: ({ data }: Edited) => (data.changed_data?.length ?? 0) > 0,
			},
			['core/common/js/api_error.js'],
		);
	});
	afterAll(() => {
		for (const [key, value] of before) {
			if (value === undefined) Reflect.deleteProperty(globals, key);
			else globals[key] = value;
		}
		rmSync(served.root, { recursive: true, force: true });
	});

	/** A run during which `typed` was typed, the editor still waiting for a pause at its end. */
	const run_over = async (typed: string | null) => {
		const { tool_transcription } = await served.load(
			'tools/tool_transcription/js/tool_transcription.js',
		);
		const { run_browser_transcription } = await served.load(
			'tools/tool_transcription/js/render_tool_transcription.js',
		);
		const written: string[] = [];
		let waiting: string | null = null;
		const data: Record<string, unknown[]> = {
			entries: [{ id: 1, lang: 'lg-spa', value: '<p>stored</p>' }],
		};
		const component = {
			lang: 'lg-spa',
			status: 'rendered',
			data,
			// component_text_area: hands over what its editor still debounces
			commit_typing: async () => {
				if (waiting !== null) data.changed_data = [{ action: 'update', value: waiting }];
				waiting = null;
			},
			change_value: async ({ changed_data }: { changed_data: { value: { value: string } }[] }) => {
				written.push(changed_data[0]?.value.value ?? '');
				return { ok: true, data: {} };
			},
		};
		const self = Object.assign(Object.create(tool_transcription.prototype), {
			transcription_component: component,
			get_tool_label: () => null,
			automatic_transcription: async () => {
				waiting = typed;
				return ['<p>run</p>'];
			},
		});
		asked = 0;
		const { saved } = await run_browser_transcription(self, {}, 'lg-spa');
		const kept = await saved.then(
			() => false,
			(error: { kept_edits?: boolean }) => error.kept_edits === true,
		);
		return { asked, kept, written };
	};

	test('text typed in the last half second of the run is an edit (RDF-49)', async () => {
		answer = false;
		expect(await run_over('<p>typed</p>')).toEqual({ asked: 1, kept: true, written: [] });
		answer = true;
		expect(await run_over('<p>typed</p>')).toEqual({
			asked: 1,
			kept: false,
			written: ['<p>run</p>'],
		});
		expect(await run_over(null)).toEqual({ asked: 0, kept: false, written: ['<p>run</p>'] });
	});
});

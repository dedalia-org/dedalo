/**
 * Gate (RCX-036): tool_assistant's conversation threads — prompts and model
 * answers quoting record content — are per USER and die at logout.
 *
 * Before: the localStorage key was `dedalo_assistant_threads_v2::<entity>`, no
 * user part; logout cleared other stores, not this one. On a shared browser the
 * next user got the previous user's active thread replayed and its wire history
 * resent under their own session.
 *
 * Measured by BEHAVIOUR, not spelling: the real conversation_store.js runs
 * against an in-memory localStorage, and the real `page.delete_cache` body (cut
 * from page.js at its own markers) runs against the same storage.
 *
 * Also the turn driver around it: the SHIPPED assistant_controller.js, run against a
 * scripted stream and a recording chat view. A turn belongs to the thread it was asked in.
 */

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { HISTORY_MAX_ENTRIES } from '../../src/core/concepts/agent_history.ts';

const REPO = join(import.meta.dir, '..', '..');

class MemoryStorage {
	private readonly map = new Map<string, string>();
	get length(): number {
		return this.map.size;
	}
	key(index: number): string | null {
		return [...this.map.keys()][index] ?? null;
	}
	getItem(key: string): string | null {
		return this.map.get(key) ?? null;
	}
	setItem(key: string, value: string): void {
		this.map.set(key, String(value));
	}
	removeItem(key: string): void {
		this.map.delete(key);
	}
	keys(): string[] {
		return [...this.map.keys()];
	}
}

const storage = new MemoryStorage();
const globals = globalThis as unknown as {
	window?: { localStorage: MemoryStorage };
	page_globals?: { dedalo_entity?: string; user_id?: number | string | null };
};
// Browser globals for this file only — `bun test` is ONE process; a `window`
// left behind makes every later file believe it runs in a browser.
const priorWindow = globals.window;
const priorPageGlobals = globals.page_globals;
afterAll(() => {
	if (priorWindow === undefined) Reflect.deleteProperty(globals, 'window');
	else globals.window = priorWindow;
	if (priorPageGlobals === undefined) Reflect.deleteProperty(globals, 'page_globals');
	else globals.page_globals = priorPageGlobals;
});
globals.window = { localStorage: storage };
globals.page_globals = { dedalo_entity: 'zzentity', user_id: 101 };

const { conversation_store } = (await import(
	join(REPO, 'tools/tool_assistant/js/conversation_store.js')
)) as {
	conversation_store: new () => {
		create(): string;
		save(id: string, messages: unknown[], extra?: Record<string, unknown>): void;
		list(): { id: string }[];
		get_active_id(): string | null;
	};
};

function userOpens(userId: number | null) {
	globals.page_globals = { dedalo_entity: 'zzentity', user_id: userId };
	return new conversation_store();
}

beforeEach(() => {
	for (const key of storage.keys()) storage.removeItem(key);
});

describe('the thread store is keyed by the user', () => {
	test("user B on the same browser never sees user A's threads", () => {
		const a = userOpens(101);
		const id = a.create();
		a.save(id, [{ role: 'user', text: 'SECRET informant question' }], {
			history: [{ role: 'assistant', text: 'SECRET answer' }],
		});
		expect(a.list().length).toBe(1);

		const b = userOpens(202);
		expect(b.list()).toEqual([]);
		expect(b.get_active_id()).toBeNull();
		// …and A's blob is gone from the browser, not merely hidden from B.
		expect(storage.keys().some((key) => storage.getItem(key)?.includes('SECRET'))).toBe(false);
	});

	test('a pre-fix per-installation key is purged when the store opens', () => {
		storage.setItem(
			'dedalo_assistant_threads_v2::zzentity',
			'{"threads":{"x":{"messages":["old"]}}}',
		);
		userOpens(101);
		expect(storage.getItem('dedalo_assistant_threads_v2::zzentity')).toBeNull();
	});

	test("opening the store never touches ANOTHER installation's keys on the same origin", () => {
		storage.setItem('dedalo_assistant_threads_v2::otherentity::101', 'OTHER-INSTALL');
		storage.setItem('dedalo_assistant_threads_v2::otherentity', 'OTHER-LEGACY');
		storage.setItem('dedalo_assistant_threads_v2::zzentity::x::7', 'NESTED-ENTITY');
		storage.setItem('dedalo_assistant_threads_v2::zzentity::202', 'PREVIOUS-USER');
		userOpens(101);
		expect(storage.getItem('dedalo_assistant_threads_v2::otherentity::101')).toBe('OTHER-INSTALL');
		expect(storage.getItem('dedalo_assistant_threads_v2::otherentity')).toBe('OTHER-LEGACY');
		expect(storage.getItem('dedalo_assistant_threads_v2::zzentity::x::7')).toBe('NESTED-ENTITY');
		// …while this installation's previous user is gone.
		expect(storage.getItem('dedalo_assistant_threads_v2::zzentity::202')).toBeNull();
	});

	test("an OLDER key version of THIS installation is purged on open; another installation's stays", () => {
		storage.setItem('dedalo_assistant_threads_v1::zzentity', 'V1-SHARED');
		storage.setItem('dedalo_assistant_threads_v1::zzentity::202', 'V1-PREVIOUS-USER');
		storage.setItem('dedalo_assistant_threads_v1::otherentity', 'V1-OTHER-INSTALL');
		storage.setItem('dedalo_assistant_threads_v1::zzentity::x::7', 'V1-NESTED-ENTITY');
		userOpens(101);
		expect(storage.getItem('dedalo_assistant_threads_v1::zzentity')).toBeNull();
		expect(storage.getItem('dedalo_assistant_threads_v1::zzentity::202')).toBeNull();
		expect(storage.getItem('dedalo_assistant_threads_v1::otherentity')).toBe('V1-OTHER-INSTALL');
		expect(storage.getItem('dedalo_assistant_threads_v1::zzentity::x::7')).toBe('V1-NESTED-ENTITY');
	});

	test('no user id gets its own namespace, never a shared one', () => {
		const anon = userOpens(null);
		anon.save(anon.create(), [{ role: 'user', text: 'q' }]);
		expect(storage.keys()).toEqual(['dedalo_assistant_threads_v2::zzentity::anon']);
	});
});

describe('logout (page.delete_cache) purges every assistant-thread key — and only logout', () => {
	const PAGE = readFileSync(join(REPO, 'client/dedalo/core/page/js/page.js'), 'utf8');
	const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
		...args: string[]
	) => (...values: unknown[]) => Promise<void>;

	/** The REAL delete_cache, cut from page.js at its own markers. */
	function realDeleteCache(data_manager: unknown) {
		const signature = 'page.prototype.delete_cache = async function (options = {}) {';
		const start = PAGE.indexOf(signature);
		const end = PAGE.indexOf('}//end delete_cache');
		expect(start).toBeGreaterThan(0);
		const body = PAGE.slice(start + signature.length, end);
		const run = new AsyncFunction('data_manager', 'window', 'options', body);
		return (options?: { logout?: boolean }) =>
			run(data_manager, { localStorage: storage }, options ?? {});
	}

	/** The argument each event handler hands delete_cache, read from init(). */
	function handlerCall(handler: string): string {
		const at = PAGE.indexOf(`const ${handler} = () => {`);
		expect(at).toBeGreaterThan(0);
		const call = PAGE.slice(at, at + 200).match(/self\.delete_cache\(([^)]*)\)/);
		expect(call).not.toBeNull();
		return (call as RegExpMatchArray)[1] as string;
	}

	function plant(): void {
		storage.setItem('dedalo_assistant_threads_v2::zzentity::101', 'A');
		storage.setItem('dedalo_assistant_threads_v2::zzentity', 'legacy');
		storage.setItem('dedalo_assistant_threads_v2::otherentity::5', 'other install');
		storage.setItem('dedalo_assistant_prefs', 'keep');
	}

	test('quit → logout purge: the whole family goes, other keys untouched', async () => {
		plant();
		const quitArgument = handlerCall('quit_handler');
		const options = new Function(`return (${quitArgument})`)() as { logout?: boolean };
		await realDeleteCache({ delete_local_db_data_by_prefix: async () => {} })(options);
		expect(storage.keys()).toEqual(['dedalo_assistant_prefs']);
	});

	test('change_lang keeps the threads (same user, same browser)', async () => {
		plant();
		expect(handlerCall('change_lang_handler')).toBe('');
		await realDeleteCache({ delete_local_db_data_by_prefix: async () => {} })();
		expect(storage.keys().length).toBe(4);
	});

	test('the purge runs BEFORE the first await: IndexedDB deletes that never resolve still see it', () => {
		plant();
		const pending = realDeleteCache({
			delete_local_db_data_by_prefix: () => new Promise(() => {}),
		})({
			logout: true,
		});
		// Synchronously after the call — no microtask has run, the deletes hang.
		expect(storage.keys()).toEqual(['dedalo_assistant_prefs']);
		void pending;
	});
});

// ---------------------------------------------------------------------------
// The controller: one conversation, one turn, one plan
// ---------------------------------------------------------------------------

interface Turn {
	options: {
		history: { role: string; text: string }[];
		model?: string;
		images?: unknown[];
		context?: Record<string, unknown>;
	};
	signal: AbortSignal;
	on_delta(text: string): void;
	on_tool_use(data: { id: string; name: string }): void;
	on_tool_result(data: { id: string; ok: boolean }): void;
	on_final(data: Record<string, unknown>): void;
	on_error(error: unknown): void;
	end(): void;
}
interface Thread {
	id: string;
	messages: { role: string; content: string }[];
	history: { role: string; text: string }[];
}
interface Controller {
	_chat_render: Record<string, unknown>;
	_capabilities: unknown;
	_attachments: unknown[];
	_model_id: string | null;
	_store: { create(): string; get(id: string): Thread | null };
	_thread: Thread;
	_open_thread(id: string): Thread;
	_show_thread(thread: Thread): void;
	_use_active_model(): { id: string } | null;
	_handle_user_message(message: string): Promise<void>;
	_new_conversation(): void;
	_load_thread(id: string): void;
	_delete_thread(id: string): void;
}

/** What the page and the server give the controller; each case sets its own. */
const page = {
	turns: [] as Turn[],
	instances: [] as Record<string, unknown>[],
	apply: async (): Promise<unknown> => ({ ok: true, data: { ok: true, data: { applied: [{}] } } }),
};
(globalThis as Record<string, unknown>).zz_assistant_page = page;
afterAll(() => Reflect.deleteProperty(globalThis, 'zz_assistant_page'));

const IMPORT_STUBS: Record<string, string> = {
	'core/common/js/data_manager.js':
		'export const data_manager = {request: (r) => globalThis.zz_assistant_page.apply(r)}\n',
	'core/common/js/error_dispatch.js': 'export const handle_api_error = async () => {}\n',
	'core/common/js/api_error.js':
		'export class ApiError extends Error {}\nexport const CLIENT_ERROR = {}\nexport const client_failure = (error) => ({ok: false, error})\nexport const request_failed = (r) => r.ok !== true\nexport const response_data = (r) => r.data\n',
	'core/common/js/render_api_error.js': 'export const error_text = (e) => e.code\n',
	'core/common/js/instances.js':
		'export const get_all_instances = () => globalThis.zz_assistant_page.instances\n',
	'core/services/service_upload/js/upload_transport.js':
		'export const create_transfer = () => {}\n',
	'tools/tool_assistant/js/agent_stream.js':
		'export const agent_stream = (turn) => new Promise((end) => { turn.signal.addEventListener("abort", end); globalThis.zz_assistant_page.turns.push({...turn, end}) })\n',
};

const scratch = mkdtempSync(join(tmpdir(), 'dd-assistant-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
/** The shipped bytes, in a tree whose browser imports are stubs. */
for (const name of [
	'assistant_controller',
	'chat_render',
	'client_context',
	'conversation_store',
	'tool_labels',
]) {
	const file = `tools/tool_assistant/js/${name}.js`;
	mkdirSync(dirname(join(scratch, file)), { recursive: true });
	cpSync(join(REPO, file), join(scratch, file));
}
const MARKDOWN = 'core/common/js/utils/markdown.js';
mkdirSync(dirname(join(scratch, MARKDOWN)), { recursive: true });
cpSync(join(REPO, 'client/dedalo', MARKDOWN), join(scratch, MARKDOWN));
for (const [file, source] of Object.entries(IMPORT_STUBS)) {
	mkdirSync(dirname(join(scratch, file)), { recursive: true });
	writeFileSync(join(scratch, file), source);
}
const { assistant_controller } = (await import(
	join(scratch, 'tools/tool_assistant/js/assistant_controller.js')
)) as { assistant_controller: new (options: object) => Controller };
const { markdown } = (await import(join(scratch, MARKDOWN))) as {
	markdown: { render(source: string, options?: object): string };
};

/** A chat view that records what is on screen, in order. */
function recordingChat() {
	const screen: string[] = [];
	const chips: string[] = [];
	const plan: { decide: ((confirmed: boolean) => void) | null } = { decide: null };
	const input = { open: true };
	let streaming = '';
	const view: Record<string, unknown> = {
		screen,
		chips,
		plan,
		input,
		add_user_message: (text: string) => screen.push(`user: ${text}`),
		add_assistant_message: (text: string) => screen.push(`answer: ${text}`),
		add_system_message: (text: string) => screen.push(`notice: ${text}`),
		append_token: (text: string) => {
			streaming += text;
		},
		finalize_assistant_message: () => {
			if (streaming.trim() !== '') screen.push(`answer: ${streaming}`);
			streaming = '';
		},
		add_tool_call: (name: string) => screen.push(`tool: ${name}`),
		add_apply_report: () => screen.push('report'),
		confirm_plan: () =>
			new Promise<boolean>((resolve) => {
				plan.decide = resolve;
			}),
		clear_messages: () => {
			screen.length = 0;
			streaming = '';
			plan.decide?.(false);
			plan.decide = null;
		},
		clear_attachment_chips: () => {
			chips.length = 0;
		},
		add_attachment_chip: (name: string) => chips.push(name),
		hide_input: () => {
			input.open = false;
		},
		show_input: () => {
			input.open = true;
		},
		show_thinking: () => {},
		update_tool_call: () => {},
		set_model_badge: (label: string) => {
			view.badge = label;
		},
		set_attachments_visible: (visible: boolean) => {
			view.attach = visible;
		},
	};
	return view as typeof view & {
		screen: string[];
		chips: string[];
		plan: typeof plan;
		input: typeof input;
	};
}

const MODELS = [
	{ id: 'old-default', label: 'Default', egress: 'local', vision: false, default: true },
	{ id: 'seeing', label: 'Seeing', egress: 'local', vision: true },
];

function openAssistant() {
	globals.page_globals = { dedalo_entity: 'zzentity', user_id: 101 };
	page.turns = [];
	page.instances = [];
	const controller = new assistant_controller({});
	const chat = recordingChat();
	controller._chat_render = chat;
	controller._capabilities = { models: MODELS, write_allowed: true };
	controller._show_thread(controller._open_thread(controller._store.create()));
	return { controller, chat };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const lastTurn = () => page.turns.at(-1) as Turn;

describe('a turn shows and saves the same thing (RDA-429/502)', () => {
	test('text, a tool, text: two messages around the tool, on screen and after a reload', async () => {
		const { controller, chat } = openAssistant();
		const done = controller._handle_user_message('q');
		const turn = lastTurn();
		turn.on_delta('Let me look.');
		turn.on_tool_use({ id: 't1', name: 'dedalo_resolve' });
		turn.on_tool_result({ id: 't1', ok: true });
		turn.on_delta('## Results');
		turn.on_final({ answer: '## Results', stop: 'end_turn', history: [] });
		turn.end();
		await done;
		expect(chat.screen).toEqual([
			'user: q',
			'answer: Let me look.',
			'tool: dedalo_resolve',
			'answer: ## Results',
		]);
		expect(controller._store.get(controller._thread.id)?.messages).toEqual([
			{ role: 'user', content: 'q' },
			{ role: 'assistant', content: 'Let me look.' },
			{ role: 'assistant', content: '## Results' },
		]);
	});

	test('every incomplete end says so, on screen and in the saved thread', async () => {
		for (const [stop, said] of [
			['max_tokens', /cut/],
			['max_iterations', /limit of steps/],
			['refusal', /declined/],
		] as const) {
			const { controller, chat } = openAssistant();
			const done = controller._handle_user_message('q');
			lastTurn().on_delta('Partial');
			lastTurn().on_final({ answer: stop === 'refusal' ? '' : 'Partial', stop, history: [] });
			lastTurn().end();
			await done;
			expect(chat.screen.filter((line) => line === 'answer: Partial')).toHaveLength(1);
			expect(chat.screen.at(-1)).toMatch(said);
			expect(controller._thread.messages.at(-1)?.role).toBe('system');
		}
		const { controller, chat } = openAssistant();
		const done = controller._handle_user_message('q');
		lastTurn().on_final({ answer: 'Whole', stop: 'end_turn', history: [] });
		lastTurn().end();
		await done;
		expect(chat.screen).toEqual(['user: q', 'answer: Whole']);
	});
});

describe('a turn belongs to the conversation it was asked in (RDA-519/565/566)', () => {
	test('opening another conversation stops the answer and leaves that conversation alone', async () => {
		const { controller, chat } = openAssistant();
		const a = controller._thread;
		const first = controller._handle_user_message('question of A');
		lastTurn().on_final({ answer: 'A1', stop: 'end_turn', history: [{ role: 'user', text: 'A' }] });
		lastTurn().end();
		await first;
		controller._new_conversation();
		const b = controller._thread;
		b.history = [{ role: 'user', text: 'B' }];
		controller._load_thread(a.id);

		const done = controller._handle_user_message('second of A');
		const running = lastTurn();
		running.on_delta('half');
		controller._load_thread(b.id);
		expect(running.signal.aborted).toBe(true);
		expect(chat.input.open).toBe(true);
		running.on_final({
			answer: 'late',
			stop: 'end_turn',
			history: [{ role: 'user', text: 'LATE' }],
		});
		await done;
		expect(b.history).toEqual([{ role: 'user', text: 'B' }]);
		expect(b.messages).toEqual([]);
		expect(chat.screen.some((line) => line.includes('half'))).toBe(false);
		// A kept what it had shown.
		expect(controller._store.get(a.id)?.messages.map((message) => message.content)).toContain(
			'half',
		);
		expect(controller._store.get(a.id)?.history).toEqual([{ role: 'user', text: 'A' }]);
	});

	test('a plan blocks the next question until it is applied, and its outcome is in the history', async () => {
		const { controller, chat } = openAssistant();
		let applied: (value: unknown) => void = () => {};
		const answer = { ok: true, data: { ok: true, data: { applied: [{ op_id: 'op1' }] } } };
		const defaultApply = page.apply;
		page.apply = () =>
			new Promise((resolve) => {
				applied = resolve;
			});
		try {
			const done = controller._handle_user_message('create it');
			lastTurn().on_final({
				answer: 'Plan',
				stop: 'change_plan',
				history: [{ role: 'user', text: 'create it' }],
				change_plan: { ops: [], plan_hash: 'h' },
			});
			lastTurn().end();
			await settle();
			expect(chat.input.open).toBe(false);
			await controller._handle_user_message('too early');
			expect(page.turns).toHaveLength(1);
			chat.plan.decide?.(true);
			await settle();
			expect(chat.input.open).toBe(false); // still applying
			// Leaving and coming back while it applies: the same thread, still busy.
			const { id } = controller._thread;
			controller._new_conversation();
			expect(chat.input.open).toBe(true);
			controller._load_thread(id);
			expect(chat.input.open).toBe(false);
			applied(answer);
			await done;
			expect(chat.input.open).toBe(true);
			expect(controller._thread.history.at(-1)?.text).toContain('I confirmed the plan');
			expect(controller._store.get(id)?.history.at(-1)?.text).toContain('I confirmed the plan');
		} finally {
			page.apply = defaultApply;
		}
	});

	test('leaving a plan undecided declines it: nothing is applied', async () => {
		const { controller } = openAssistant();
		const thread = controller._thread;
		const done = controller._handle_user_message('create it');
		lastTurn().on_final({
			answer: 'P',
			stop: 'change_plan',
			history: [],
			change_plan: { ops: [] },
		});
		lastTurn().end();
		await settle();
		controller._new_conversation();
		await done;
		expect(thread.history.at(-1)?.text).toContain('declined');
	});

	test('a deleted conversation is not brought back by its own ending turn', async () => {
		const { controller } = openAssistant();
		const { id } = controller._thread;
		const done = controller._handle_user_message('q');
		controller._delete_thread(id);
		await done;
		expect(controller._store.get(id)).toBeNull();
	});

	test('chips and pending attachments leave together', async () => {
		const { controller, chat } = openAssistant();
		const attach = () => {
			controller._attachments = [{ key_dir: 'assistant', tmp_name: 'a.png' }];
			chat.chips.push('a.png');
		};
		attach();
		controller._new_conversation();
		expect([controller._attachments, chat.chips]).toEqual([[], []]);
		attach();
		const done = controller._handle_user_message('q');
		expect(lastTurn().options.images).toHaveLength(1);
		expect([controller._attachments, chat.chips]).toEqual([[], []]);
		lastTurn().end();
		await done;
	});
});

describe('what a turn sends', () => {
	test('a stored conversation whose model left the catalog runs on the default (RDA-550)', async () => {
		const { controller, chat } = openAssistant();
		const { id } = controller._thread;
		for (const [model, resolved] of [
			['gone', MODELS[0]],
			['seeing', MODELS[1]],
			['old-default', MODELS[0]],
		] as const) {
			controller._new_conversation();
			(controller._open_thread(id) as Thread & { model_id: string }).model_id = model;
			controller._load_thread(id);
			expect(controller._model_id).toBe(resolved?.id as string);
			expect([chat.badge, chat.attach]).toEqual([resolved?.label, resolved?.vision]);
		}
		const done = controller._handle_user_message('q');
		expect(lastTurn().options.model).toBe('old-default');
		lastTurn().end();
		await done;
	});

	test('a conversation stored longer than the server accepts is sent trimmed (RDA-483)', async () => {
		const { controller } = openAssistant();
		controller._thread.history = Array.from({ length: 81 }, (_, i) => ({
			role: i % 2 === 0 ? 'user' : 'assistant',
			text: `t${i}`,
		}));
		const done = controller._handle_user_message('q');
		const { history } = lastTurn().options;
		expect(history.length).toBeLessThanOrEqual(HISTORY_MAX_ENTRIES);
		expect(history.length).toBeGreaterThan(HISTORY_MAX_ENTRIES - 2);
		expect([history[0]?.role, history.at(-1)?.text]).toEqual(['user', 't80']);
		lastTurn().end();
		await done;
	});

	test('the open record and the focused field travel as context (RDA-546)', async () => {
		const { controller } = openAssistant();
		const caller = { model: 'page' };
		const field = {
			model: 'component_input_text',
			tipo: 'test52',
			label: 'Title',
			section_tipo: 'test3',
			section_id: '7',
			data: { entries: [{ value: 'Hello' }] },
		};
		const section = {
			model: 'section',
			mode: 'edit',
			section_tipo: 'test3',
			section_id: 7,
			caller,
		};
		page.instances = [
			{ ...section, section_tipo: 'test2', section_id: 1, caller: { model: 'component_portal' } },
			section,
			field,
		];
		(globals.page_globals as Record<string, unknown>).component_active = field;
		const sent = async () => {
			const done = controller._handle_user_message('this record?');
			const { context } = lastTurn().options;
			lastTurn().end();
			await done;
			return context;
		};
		expect(await sent()).toMatchObject({
			section_tipo: 'test3',
			section_id: 7,
			component_tipo: 'test52',
			mode: 'edit',
			summary: expect.stringContaining('Hello'),
		});
		// A list names its section and no record; a page with no section says nothing.
		page.instances = [{ ...section, mode: 'list', section_id: null }, field];
		const list = await sent();
		expect(list).toMatchObject({ section_tipo: 'test3', mode: 'list' });
		expect([list?.section_id, list?.component_tipo]).toEqual([undefined, undefined]);
		page.instances = [];
		expect(await sent()).toBeUndefined();
	});
});

describe('the shapes the system prompt asks for render (RDA-430)', () => {
	const record_href = (tipo: string, id: string) => `/page/?tipo=${tipo}&id=${id}`;
	const cite = (tipo: string, id: number) =>
		`<a href="/page/?tipo=${tipo}&amp;id=${id}" target="_blank" rel="noopener noreferrer">${tipo}/${id}</a>`;

	test('a table of records right after its intro, each record a link', () => {
		const html = markdown.render(
			'Results:\n| Record | Mint |\n|---|:--:|\n| test3/1 | Rome \\| Ostia |\n| `a|b` | <i> |\nAfter',
			{ record_href },
		);
		expect(html).toBe(
			`<p class="md_paragraph">Results:</p>\n<div class="md_table_wrap"><table class="md_table"><thead><tr><th>Record</th><th>Mint</th></tr></thead><tbody><tr><td>${cite('test3', 1)}</td><td>Rome | Ostia</td></tr><tr><td><code class="md_code_inline">a|b</code></td><td>&lt;i&gt;</td></tr></tbody></table></div>\n<p class="md_paragraph">After</p>`,
		);
	});

	test('a list right after a text line; a year that opens a line stays prose', () => {
		expect(markdown.render('Results:\n- a\n  more\n- b')).toBe(
			'<p class="md_paragraph">Results:</p>\n<ul class="md_list"><li>a<br>more</li><li>b</li></ul>',
		);
		expect(markdown.render('It was in\n1936. Then')).toBe(
			'<p class="md_paragraph">It was in<br>1936. Then</p>',
		);
	});

	test('a citation is a link only between its delimiters, and only for a caller that opens records', () => {
		expect(markdown.render('Coin (test3/5)', { record_href })).toContain(`(${cite('test3', 5)})`);
		expect(markdown.render('an mp3/4 file', { record_href })).not.toContain('<a');
		expect(markdown.render('Coin (test3/5)')).not.toContain('<a');
	});
});

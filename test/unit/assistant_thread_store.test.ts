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
import {
	STAGED_IMAGE_MAX_BYTES,
	STAGED_IMAGES_MAX_TOTAL_BYTES,
} from '../../src/core/api/handlers/dd_mcp_api.ts';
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
	messages: { role: string; content?: string; report?: unknown }[];
	history: { role: string; text: string }[];
}
interface Controller {
	_recover_delays: number[];
	_attach_file(file: { name: string; type: string; size: number }): Promise<void>;
	_chat_render: Record<string, unknown>;
	_capabilities: unknown;
	_attachments: unknown[];
	_model_id: string | null;
	_client_context: { get_value_string(instance: object): string };
	_store: {
		create(): string;
		get(id: string): Thread | null;
		save(id: string, messages: unknown[]): number | null;
	};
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
	apply: async (_request?: unknown): Promise<unknown> => ({
		ok: true,
		data: { ok: true, data: { applied: [{}] } },
	}),
	/** The server's answer to a question about a call it was already sent. */
	replay: async (_handle?: unknown): Promise<unknown> => ({ ok: true, data: {} }),
	/** The multipart upload of an attachment. */
	upload: async (file: { name: string }): Promise<unknown> => ({
		ok: true,
		file_data: { key_dir: 'assistant', tmp_name: `tmp_${file.name}` },
	}),
	quit: [] as (() => void)[],
	notifications: [] as { msg: string; type: string }[],
};
(globalThis as Record<string, unknown>).zz_assistant_page = page;
afterAll(() => Reflect.deleteProperty(globalThis, 'zz_assistant_page'));

const IMPORT_STUBS: Record<string, string> = {
	'core/common/js/data_manager.js':
		'export const data_manager = {request: (r) => globalThis.zz_assistant_page.apply(r), replay: (h) => globalThis.zz_assistant_page.replay(h)}\n',
	'core/common/js/error_dispatch.js':
		'export const handle_api_error = async () => {}\nexport const outcome_unknown = (e) => /^(client|idempotency)\\./.test(e.code)\n',
	'core/common/js/unknown_outcome.js':
		'export const is_replayable = (held) => held.replay !== undefined\n',
	'core/common/js/event_manager.js':
		'const page = globalThis.zz_assistant_page\nexport const event_manager = {subscribe: (_name, fn) => page.quit.push(fn), unsubscribe: () => {}, publish: (_name, data) => page.notifications.push(data)}\n',
	'core/common/js/api_error.js':
		'export class ApiError extends Error {}\nexport const CLIENT_ERROR = {}\nexport const client_failure = (error) => ({ok: false, error})\nexport const request_failed = (r) => r.ok !== true\nexport const response_data = (r) => r.data\n',
	'core/common/js/render_api_error.js': 'export const error_text = (e) => e.code\n',
	'core/common/js/instances.js':
		'export const get_all_instances = () => globalThis.zz_assistant_page.instances\n',
	'core/services/service_upload/js/upload_transport.js':
		'export const create_transfer = ({file}) => ({start: () => globalThis.zz_assistant_page.upload(file)})\n',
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
	'plan_outcome',
	'thread_sync',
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

interface Chip {
	name: string;
	uploading: boolean;
}

/** A chat view that records what is on screen, in order. */
function recordingChat() {
	const screen: string[] = [];
	const chips: Chip[] = [];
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
		add_apply_report: (report: unknown) => screen.push(`report: ${JSON.stringify(report)}`),
		report_title: (report: { failed?: unknown; error?: unknown }) => ({
			complete: !report.failed && !report.error,
			text: report.failed || report.error ? 'failed' : 'applied',
		}),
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
		add_attachment_chip: (name: string, uploading = false) => {
			const chip = { name, uploading };
			chips.push(chip);
			return chip;
		},
		set_attachment_ready: (chip: Chip) => {
			chip.uploading = false;
		},
		remove_attachment_chip: (chip: Chip) => {
			chips.splice(chips.indexOf(chip), 1);
		},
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
		chips: Chip[];
		plan: typeof plan;
		input: typeof input;
	};
}

const MODELS = [
	{ id: 'old-default', label: 'Default', egress: 'local', vision: false, default: true },
	{ id: 'seeing', label: 'Seeing', egress: 'local', vision: true },
];

function openAssistant(threadId?: string) {
	globals.page_globals = { dedalo_entity: 'zzentity', user_id: 101 };
	page.turns = [];
	page.instances = [];
	page.notifications = [];
	const controller = new assistant_controller({});
	const chat = recordingChat();
	controller._chat_render = chat;
	controller._capabilities = { models: MODELS, write_allowed: true };
	controller._show_thread(controller._open_thread(threadId ?? controller._store.create()));
	controller._recover_delays = [0, 0];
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
			chat.chips.push({ name: 'a.png', uploading: false });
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

/** Ask one question and let it answer. */
async function exchange(controller: Controller, question: string, answer: string) {
	const done = controller._handle_user_message(question);
	const turn = lastTurn();
	const history = turn.options.history.concat([
		{ role: 'user', text: question },
		{ role: 'assistant', text: answer },
	]);
	turn.on_final({ answer, stop: 'end_turn', history });
	turn.end();
	await done;
}
const said = (thread: Thread | null) => thread?.messages.map((message) => message.content);
const told = (thread: Thread | null) => thread?.history.map((entry) => entry.text);

describe('one conversation open in two places (RDA-1367)', () => {
	test('each one adds to what the other saved, on screen and in the history the model gets', async () => {
		const a = openAssistant();
		const { id } = a.controller._thread;
		const b = openAssistant(id);
		await exchange(a.controller, 'QA', 'AA');
		await exchange(b.controller, 'QB', 'AB');
		const stored = a.controller._store.get(id);
		expect(said(stored)).toEqual(['QA', 'AA', 'QB', 'AB']);
		expect(told(stored)).toEqual(['QA', 'AA', 'QB', 'AB']);
		expect(b.chat.screen).toEqual(['user: QA', 'answer: AA', 'user: QB', 'answer: AB']);
	});

	test('two answers at the same time: both are kept', async () => {
		const a = openAssistant();
		const { id } = a.controller._thread;
		await exchange(a.controller, 'Q0', 'A0');
		const b = openAssistant(id);
		const waiting = b.controller._handle_user_message('QB');
		const turn = lastTurn();
		await exchange(a.controller, 'QA', 'AA');
		turn.on_final({
			answer: 'AB',
			stop: 'end_turn',
			history: ['Q0', 'A0', 'QB', 'AB'].map((text, i) => ({
				role: i % 2 === 0 ? 'user' : 'assistant',
				text,
			})),
		});
		turn.end();
		await waiting;
		const all = ['Q0', 'A0', 'QA', 'AA', 'QB', 'AB'];
		expect(said(b.controller._store.get(id))).toEqual(all);
		expect(told(b.controller._store.get(id))).toEqual(all);
		expect(b.chat.screen.map((line) => line.split(': ')[1])).toEqual(all);
	});

	test('one deleted in the other window is not brought back, and the user is told', async () => {
		const a = openAssistant();
		const { id } = a.controller._thread;
		const b = openAssistant(id);
		a.controller._delete_thread(id);
		await exchange(b.controller, 'QB', 'AB');
		expect(b.controller._store.get(id)).toBeNull();
		expect(b.chat.screen[0]).toMatch(/not saved/);
	});
});

describe('logging out while an answer is arriving (RDA-1598)', () => {
	test('the answer that ends later writes nothing back', async () => {
		const { controller } = openAssistant();
		const done = controller._handle_user_message('SECRET');
		// what page.delete_cache({logout:true}) does to the storage (its own leg above)
		for (const key of storage.keys()) storage.removeItem(key);
		lastTurn().on_final({ answer: 'SECRET', stop: 'end_turn', history: [] });
		lastTurn().end();
		await done;
		expect(storage.keys()).toHaveLength(0);
	});

	test('the store creates no record of its own when it saves', () => {
		const { controller } = openAssistant();
		expect(controller._store.save('zz_gone', [])).toBeNull();
		expect(controller._store.get('zz_gone')).toBeNull();
	});

	test('the window that logs out stops its answer', async () => {
		const { controller } = openAssistant();
		const done = controller._handle_user_message('q');
		page.quit.at(-1)?.();
		expect(lastTurn().signal.aborted).toBe(true);
		await done;
	});
});

describe('the outcome of a plan (RDA-1066/1414/1451)', () => {
	const PLAN = {
		plan_hash: 'h',
		summary: 'S',
		ops: [
			{
				op_id: 'op1',
				tool: 'dedalo_create_record',
				summary: 'New coin',
				args: { section_tipo: 'test3' },
			},
			{
				op_id: 'op2',
				tool: 'dedalo_set_field',
				summary: 'Its name',
				args: { section_tipo: 'test3', section_id: { ref: 'op1' } },
			},
			{
				op_id: 'op3',
				tool: 'dedalo_set_field',
				summary: 'Its date',
				args: { section_tipo: 'test3', section_id: 7 },
			},
		],
	};
	const ANSWERED = { apply: page.apply, replay: page.replay };

	/** Ask, confirm the plan, and let it end; `leave` = the user opens another conversation meanwhile. */
	async function applied(
		answers: { apply: unknown; replay?: unknown[] },
		leave = false,
	): Promise<ReturnType<typeof openAssistant> & { thread: Thread; replays: number }> {
		const opened = openAssistant();
		const { controller, chat } = opened;
		const thread = controller._thread;
		const replies = [...(answers.replay ?? [])];
		let replays = 0;
		let release: () => void = () => {};
		const left = new Promise<void>((resolve) => {
			release = resolve;
		});
		page.apply = async () => {
			await left;
			return answers.apply;
		};
		page.replay = async () => {
			replays += 1;
			return replies.shift();
		};
		try {
			const done = controller._handle_user_message('do it');
			lastTurn().on_final({ answer: 'P', stop: 'change_plan', history: [], change_plan: PLAN });
			lastTurn().end();
			await settle();
			chat.plan.decide?.(true);
			await settle();
			if (leave) controller._new_conversation();
			release();
			await done;
		} finally {
			Object.assign(page, ANSWERED);
		}
		return { ...opened, thread, replays };
	}
	const failure = (code: string, extra = {}) => ({
		ok: false,
		error: { code },
		replay: {},
		...extra,
	});
	const PARTLY = {
		ok: true,
		data: {
			ok: true,
			data: {
				applied: [{ op_id: 'op1', result: { section_id: 12, all: 'x'.repeat(5000) } }],
				failed: {
					op_id: 'op2',
					error: { ok: false, error: { code: 'perm.denied', message: 'No', hint: 'Ask' } },
				},
				skipped: ['op3'],
				created: { op1: 12 },
				found: {},
			},
		},
	};

	test('a plan that stopped half way: the model is told what ran, on which record, and why it stopped', async () => {
		const { thread } = await applied({ apply: PARTLY });
		expect(thread.history.at(-1)?.text.split('\n')).toEqual([
			'[I confirmed the plan; 1 operation(s) applied.',
			'Applied: op1 dedalo_create_record "New coin" (created test3/12)',
			'Failed: op2 dedalo_set_field "Its name": perm.denied No — Ask',
			'Not run: op3 dedalo_set_field "Its date"]',
		]);
	});

	test('its report is saved with the conversation, without the operations own answers, and drawn again', async () => {
		const { controller, chat, thread } = await applied({ apply: PARTLY });
		const stored = controller._store.get(thread.id)?.messages.at(-1);
		expect(stored).toEqual({
			role: 'apply_report',
			report: {
				applied: [{ op_id: 'op1' }],
				skipped: ['op3'],
				created: { op1: 12 },
				found: {},
				failed: { op_id: 'op2', error: { code: 'perm.denied', message: 'No', hint: 'Ask' } },
			},
		});
		const drawn = chat.screen.at(-1);
		expect(drawn).toStartWith('report: ');
		controller._new_conversation();
		controller._load_thread(thread.id);
		expect(chat.screen.at(-1)).toBe(drawn as string);
	});

	test('the user is in another conversation when it ends: announced, and kept in its own', async () => {
		const { controller, chat, thread } = await applied({ apply: PARTLY }, true);
		expect(chat.screen.some((line) => line.startsWith('report'))).toBe(false);
		expect(page.notifications).toEqual([{ msg: 'Proposed changes: failed', type: 'warning' }]);
		expect(controller._store.get(thread.id)?.messages.at(-1)?.role).toBe('apply_report');
	});

	test('a lost answer is asked for again under the same key, and its report is the plan s', async () => {
		const { thread, replays } = await applied({
			apply: failure('client.timeout'),
			replay: [failure('idempotency.in_progress'), PARTLY],
		});
		expect(replays).toBe(2);
		expect(thread.history.at(-1)?.text).toContain('created test3/12');
	});

	test('an outcome nobody can tell is never told as a failure', async () => {
		const lost = failure('client.timeout');
		for (const replay of [
			[lost, lost],
			// the session ended meanwhile: that refusal says nothing about the first call
			[failure('auth.not_logged')],
		]) {
			const { thread } = await applied({ apply: lost, replay });
			expect(thread.history.at(-1)?.text).toContain('its result is unknown');
			expect(thread.messages.at(-1)?.report).toMatchObject({ unknown: true });
		}
	});

	test('a refusal is a refusal: at once, or repeated from the lost answer', async () => {
		const refused = failure('mcp.plan_hash_mismatch', { idempotent_replay: true });
		for (const answers of [
			{ apply: refused },
			{ apply: failure('client.timeout'), replay: [refused] },
		]) {
			const { thread, replays } = await applied(answers);
			expect(replays).toBe(answers.replay?.length ?? 0);
			expect(thread.history.at(-1)?.text).toContain('nothing was applied: mcp.plan_hash_mismatch');
			expect(thread.messages.at(-1)?.report).toEqual({
				error: { code: 'mcp.plan_hash_mismatch', message: 'mcp.plan_hash_mismatch' },
			});
		}
	});
});

describe('the images of a question (RDA-1274/1366)', () => {
	const MB = 1024 * 1024;
	const photo = (name: string, size = MB) => ({ name, type: 'image/jpeg', size });
	const UPLOAD = page.upload;
	function openSeeing() {
		const opened = openAssistant();
		opened.controller._model_id = 'seeing';
		opened.controller._use_active_model();
		return opened;
	}

	test('the limits are the server s, and a photo past them is refused when it is picked', async () => {
		const source = readFileSync(join(REPO, 'src/core/api/handlers/dd_mcp_api.ts'), 'utf8');
		const count = Number(source.match(/^const IMAGES_MAX = (\d+);$/m)?.[1]);
		expect(count).toBeGreaterThan(0);
		const room = Math.floor(STAGED_IMAGES_MAX_TOTAL_BYTES / STAGED_IMAGE_MAX_BYTES);
		for (const [size, fits] of [
			[1, count],
			[STAGED_IMAGE_MAX_BYTES, room],
		] as const) {
			const { controller, chat } = openSeeing();
			for (let i = 0; i <= fits; i += 1) {
				expect(controller._attachments).toHaveLength(i);
				await controller._attach_file(photo(`${i}.jpg`, size));
			}
			expect(controller._attachments).toHaveLength(fits);
			expect(chat.chips).toHaveLength(fits);
			expect(chat.screen.at(-1)).toMatch(/not added/);
		}
	});

	test('a question waits for the photo on its way; then it carries it', async () => {
		const { controller, chat } = openSeeing();
		let arrive: (value: unknown) => void = () => {};
		page.upload = () =>
			new Promise((resolve) => {
				arrive = resolve;
			});
		try {
			const uploading = controller._attach_file(photo('a.jpg'));
			expect(chat.chips).toEqual([{ name: 'a.jpg', uploading: true }]);
			await controller._handle_user_message('what is it?');
			expect(page.turns).toHaveLength(0);
			expect(chat.screen.at(-1)).toMatch(/still being uploaded/);
			arrive({ ok: true, file_data: { key_dir: 'assistant', tmp_name: 'tmp_a' } });
			await uploading;
			expect(chat.chips).toEqual([{ name: 'a.jpg', uploading: false }]);
			const done = controller._handle_user_message('what is it?');
			expect(lastTurn().options.images).toEqual([{ key_dir: 'assistant', tmp_name: 'tmp_a' }]);
			lastTurn().end();
			await done;
		} finally {
			page.upload = UPLOAD;
		}
	});

	test('a refused question gives its photos back; an answered one does not', async () => {
		const { controller, chat } = openSeeing();
		await controller._attach_file(photo('a.jpg'));
		const refused = controller._handle_user_message('q');
		expect(chat.chips).toHaveLength(0);
		lastTurn().on_error({ code: 'request.invalid' });
		lastTurn().end();
		await refused;
		expect(chat.chips.map((chip) => chip.name)).toEqual(['a.jpg']);
		const again = controller._handle_user_message('q');
		expect(lastTurn().options.images).toHaveLength(1);
		lastTurn().end();
		await again;
		expect([controller._attachments, chat.chips]).toEqual([[], []]);
	});

	test('photos given back beside those picked meanwhile never pass the limit', async () => {
		const { controller, chat } = openSeeing();
		const pick = async (name: string) =>
			await controller._attach_file(photo(name, STAGED_IMAGE_MAX_BYTES));
		for (const name of ['a.jpg', 'b.jpg']) await pick(name);
		const refused = controller._handle_user_message('q');
		for (const name of ['c.jpg', 'd.jpg']) await pick(name);
		lastTurn().on_error({ code: 'request.invalid' });
		lastTurn().end();
		await refused;
		expect(chat.chips.map((chip) => chip.name)).toEqual(['c.jpg', 'd.jpg', 'a.jpg']);
		expect(chat.screen.some((line) => /not added/.test(line))).toBe(true);
	});

	test('an upload that failed leaves no chip', async () => {
		const { controller, chat } = openSeeing();
		page.upload = async () => ({ ok: false, error: { code: 'upload.failed' } });
		try {
			await controller._attach_file(photo('a.jpg'));
			expect([controller._attachments, chat.chips]).toEqual([[], []]);
			expect(chat.screen.at(-1)).toContain('upload.failed');
		} finally {
			page.upload = UPLOAD;
		}
	});
});

describe('the open record, as the model reads it (RDA-1017)', () => {
	const PUBLISHED = { section_tipo: 'dd64', section_id: 1 };
	/** model → [stored entries, what the prompt says], one row per stored shape. */
	const SHAPES: Record<string, [unknown[], string, object?]> = {
		component_input_text: [[{ value: 'One' }, { value: 'Two' }], 'One, Two'],
		component_text_area: [[{ value: '<p>Text</p>' }], 'Text'],
		component_number: [[{ value: 0 }], '0'],
		component_email: [[{ value: 'zz@example.org' }], 'zz@example.org'],
		component_iri: [[{ iri: 'https://example.org', title: 'Site' }], 'Site (https://example.org)'],
		component_json: [[{ value: { a: 1 } }], '{"a":1}'],
		component_date: [[{ start: { year: 1999 } }], 'the date of 1999'],
		component_geolocation: [[{ lat: 0, lon: -3.5, zoom: 9 }], '0, -3.5'],
		component_portal: [[{ section_tipo: 'test3', section_id: '7' }], '[test3#7]'],
		component_check_box: [[PUBLISHED], '[dd64#1]'],
		component_radio_button: [[PUBLISHED], '[dd64#1]'],
		component_publication: [
			[PUBLISHED],
			'Yes [dd64#1]',
			{ datalist: [{ label: 'Yes', value: { ...PUBLISHED, section_id: '1' } }] },
		],
		component_section_id: [[12], '12'],
		component_password: [[{ value: 'hash' }], '********'],
		component_image: [[{ files_info: [] }], '(not shown)'],
	};

	test('a filled field of every shape says its value, an empty one says so', () => {
		const { controller } = openAssistant();
		const read = (model: string, entries: unknown[], data = {}) =>
			controller._client_context.get_value_string({
				model,
				data: { entries, ...data },
				value_to_string_value: (entry: { start: { year: number } }) =>
					`the date of ${entry.start.year}`,
			});
		for (const [model, [entries, text, data]] of Object.entries(SHAPES)) {
			expect([model, read(model, entries, data)]).toEqual([model, text]);
			for (const empty of [[], [null], [{ value: '' }], [{ id: 3, lang: 'lg-nolan' }]]) {
				expect([model, read(model, empty)]).toEqual([model, '(empty)']);
			}
		}
	});
});

/** What a card needs of an element: a tree with classes, text and a click. */
class FakeElement {
	readonly classes = new Set<string>();
	readonly children: FakeElement[] = [];
	readonly style: Record<string, string> = {};
	readonly clicks: (() => void)[] = [];
	own = '';
	disabled = false;
	readonly classList = {
		add: (...names: string[]) => {
			for (const name of names) this.classes.add(name);
		},
		remove: (...names: string[]) => {
			for (const name of names) this.classes.delete(name);
		},
		contains: (name: string) => this.classes.has(name),
	};
	set textContent(text: string) {
		this.own = text;
		this.children.length = 0;
	}
	get textContent(): string {
		return this.own + this.children.map((child) => child.textContent).join('\n');
	}
	appendChild(child: FakeElement) {
		this.children.push(child);
		return child;
	}
	remove() {}
	addEventListener(_name: string, listener: () => void) {
		this.clicks.push(listener);
	}
	find(name: string): FakeElement | undefined {
		if (this.classes.has(name)) return this;
		return this.children.map((child) => child.find(name)).find((found) => found !== undefined);
	}
}

describe('the card of an applied plan (RDA-1455)', () => {
	const DONE = [{ op_id: 'op1' }];
	test.each([
		[
			{ applied: DONE, skipped: [], created: {}, found: { op1: 7 } },
			'Applied',
			'already existed #7',
		],
		[{ applied: DONE, skipped: [], created: { op1: 8 }, found: {} }, 'Applied', 'created #8'],
		[{ applied: DONE, failed: { op_id: 'op2', error: {} }, skipped: [] }, 'Partly applied', 'op2'],
		[{ applied: [], failed: { op_id: 'op1', error: {} }, skipped: [] }, 'Apply failed', 'op1'],
		[{ error: { code: 'zz.code' } }, 'Apply failed', 'zz.code'],
		[{ unknown: true, error: { code: 'zz.code' } }, 'Result unknown', 'zz.code'],
	])('%o: the title says %p, the report %p', async (report, title, line) => {
		const { chat_render } = await import(join(scratch, 'tools/tool_assistant/js/chat_render.js'));
		const page_document = globalThis as { document?: unknown };
		const previous = page_document.document;
		page_document.document = { createElement: () => new FakeElement() };
		try {
			const view = new chat_render();
			const messages = new FakeElement();
			view._messages = messages;
			const decided = view.confirm_plan({ summary: 'S', ops: [] });
			for (const click of messages.find('assistant_plan_apply')?.clicks ?? []) click();
			expect(await decided).toBe(true);
			const card = messages.find('assistant_plan_card');
			expect(card?.classes.has('is_applying')).toBe(true);
			view.add_apply_report(report);
			expect(card?.classes.has('is_applying')).toBe(false);
			expect(card?.find('assistant_plan_title')?.textContent).toStartWith(title);
			expect(messages.find('assistant_apply_report')?.textContent).toContain(line);
		} finally {
			if (previous === undefined) Reflect.deleteProperty(page_document, 'document');
			else page_document.document = previous;
		}
	});
});

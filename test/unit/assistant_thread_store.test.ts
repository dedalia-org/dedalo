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
 */

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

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

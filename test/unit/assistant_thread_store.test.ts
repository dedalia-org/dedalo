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
	if (priorWindow === undefined) delete globals.window;
	else globals.window = priorWindow;
	if (priorPageGlobals === undefined) delete globals.page_globals;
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

	test('no user id gets its own namespace, never a shared one', () => {
		const anon = userOpens(null);
		anon.save(anon.create(), [{ role: 'user', text: 'q' }]);
		expect(storage.keys()).toEqual(['dedalo_assistant_threads_v2::zzentity::anon']);
	});
});

describe('logout (page.delete_cache) purges every assistant-thread key', () => {
	test('the real delete_cache body empties the store family, other keys untouched', async () => {
		const source = readFileSync(join(REPO, 'client/dedalo/core/page/js/page.js'), 'utf8');
		const start = source.indexOf('page.prototype.delete_cache = async function () {');
		const end = source.indexOf('}//end delete_cache');
		expect(start).toBeGreaterThan(0);
		const body = source.slice(source.indexOf('{', start) + 1, end);
		storage.setItem('dedalo_assistant_threads_v2::zzentity::101', 'A');
		storage.setItem('dedalo_assistant_threads_v2::zzentity', 'legacy');
		storage.setItem('dedalo_assistant_prefs', 'keep');
		const data_manager = { delete_local_db_data_by_prefix: async () => {} };
		const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
			...args: string[]
		) => (...values: unknown[]) => Promise<void>;
		await new AsyncFunction('data_manager', 'window', body)(data_manager, { localStorage: storage });
		expect(storage.keys()).toEqual(['dedalo_assistant_prefs']);
	});
});

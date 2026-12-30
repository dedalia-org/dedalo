/**
 * REQUEST WEIGHT BUDGET (owner ruling E2; RCY-021; WC-2026-12-11-request-weight-budget).
 *
 * WHAT WENT WRONG. The parse door bounded the body's BYTES (8 MiB authenticated)
 * and then ran `rqoSchema.safeParse` on whatever those bytes held. The SQO
 * node/depth ceilings ran AFTER zod, and no wire array declared a maximum, so
 * one 8 MiB `{"sqo":{"filter":{"$and":[1,1,…4M]}}}` cost ~7 GB of RSS and ~6 s
 * of a blocked event loop before it was refused (RCY-021, measured).
 *
 * WHAT THIS GATE MEASURES — outcomes:
 *  1. The SHIPPED defaults are E2's (the catalog, not this machine).
 *  2. The structural walk refuses each bound, names it, and admits a body at
 *     the bound. The PAYLOAD bags (`data`, the `options` values) are checked
 *     for depth only, while the `options` key count/names and the
 *     `data.changed_data` length stay charged — and the engine's own largest
 *     bodies pass (a profile's ~12 000-entry permission matrix, a 5 000-child
 *     save_order, a 5 MiB transcription), which the first cut refused.
 *  3. The walk's COST is the policy's, not the body's: a 4M-element body and a
 *     1M-element body are refused in the same (tiny) time.
 *  4. THE REAL DOOR (`handleRequest`): an 8 MiB authenticated body of 4M
 *     numbers under `$and`, `select` or `filter_by_locators` answers
 *     `request.budget_exceeded`, within a wall-time and RSS bound the old door
 *     broke by orders of magnitude. An ordinary authenticated read still runs.
 *     A DEAD session's refused body answers auth.not_logged (the relogin
 *     path), never the budget refusal. And the WORK bound reaches the wire:
 *     an 8 MiB save value of 4M items passes the walk (payload) and is
 *     refused by the save door's charge, `bound: 'work'`, before any work.
 *  5. The work budget: charges accumulate per request, past the budget the
 *     typed refusal; two concurrent requests never share a budget or a memo;
 *     outside a request a charge is a no-op; a bad charge is an invariant;
 *     DETACHED work (a job a handler submits) leaves the request's budget.
 *  6. The charging sites are wired: a census of every declared fan-out site (a
 *     floor under the outcome legs of request_fanout_linear_native and 4e).
 *
 * MUTATIONS (measured): drop `assertRequestStructure` from server.ts → leg 4
 * red (the `.max()`es alone do not bound a `z.unknown` subtree: the `data`
 * and `props` bodies); drop `.max` on `$and` with the walk in place → still
 * green (the walk is the bound; the census in rqo_scalar_bound_tripwire is
 * what reds that); drop the dead-session ternary → 4c red; drop the
 * `runWithRequestBudget` wrap in server.ts → 4e red; drop the
 * `runOutsideRequestBudget` in runDetachedFromTransaction → 5c red.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SERVER_KEYS as SERVER } from '../../src/config/catalog/server.ts';
import {
	assertRequestStructure,
	chargeRequestBudget,
	currentRequestBudget,
	memoizedInRequest,
	RequestBudget,
	type RequestStructureLimits,
	requestStructureLimits,
	runWithRequestBudget,
} from '../../src/core/api/request_budget.ts';
import securityAccessSample from '../../src/core/components/component_security_access/samples/api_data.json';
import {
	boundedOptionsBag,
	optionsKeyBudget,
	SCALAR_BOUNDS,
} from '../../src/core/concepts/scalar_bounds.ts';
import {
	registerCommitAction,
	runDetachedFromTransaction,
	sql,
	withTransaction,
} from '../../src/core/db/postgres.ts';
import {
	createSession,
	destroySession,
	getSession,
	SESSION_COOKIE,
} from '../../src/core/security/session_store.ts';
import { stripComments } from '../helpers/strip_comments.ts';

const CTX = { requestId: 'request-budget', startedAt: 0 };

const SMALL: RequestStructureLimits = {
	maxNodes: 50,
	maxDepth: 4,
	maxArray: 10,
	maxStringBytes: 100,
};

/** The refusal `fn` throws, as {code, bound} (or null when it does not throw). */
function refusalOf(fn: () => void): { code: string; bound: unknown } | null {
	try {
		fn();
		return null;
	} catch (error) {
		const typed = error as { code?: string; details?: { bound?: unknown } };
		return { code: String(typed.code), bound: typed.details?.bound };
	}
}

const tokens: string[] = [];
function liveCookie(): string {
	const token = createSession(-1, 'root', true);
	tokens.push(token);
	return `${SESSION_COOKIE}=${token}`;
}
afterAll(() => {
	for (const token of tokens) destroySession(token);
});

function post(body: string, cookie: string): Request {
	return new Request('http://localhost/api/v1/json', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', cookie },
		body,
	});
}

describe('request weight budget — E2', () => {
	test('1. the SHIPPED defaults are the ruling’s (catalog, not this machine)', () => {
		expect(SERVER.SERVER_REQUEST_MAX_NODES.default).toBe(10_000);
		expect(SERVER.SERVER_REQUEST_MAX_DEPTH.default).toBe(64);
		expect(SERVER.SERVER_REQUEST_MAX_ARRAY.default).toBe(2000);
		expect(SERVER.SERVER_REQUEST_MAX_STRING_BYTES.default).toBe(4 * 1024 * 1024);
		expect(SERVER.SERVER_REQUEST_WORK_UNITS.default).toBe(1_000_000);
	});

	test('2a. each structural bound refuses, typed and named; a body AT each bound passes', () => {
		const at = (fn: () => void) => refusalOf(fn);
		// array: 10 elements pass, 11 are refused
		expect(at(() => assertRequestStructure({ a: Array(10).fill(1) }, SMALL))).toBeNull();
		expect(at(() => assertRequestStructure({ a: Array(11).fill(1) }, SMALL))).toEqual({
			code: 'request.budget_exceeded',
			bound: 'array',
		});
		// an object is as wide as its members
		const wide: Record<string, number> = {};
		for (let index = 0; index < 11; index += 1) wide[`k${index}`] = index;
		expect(at(() => assertRequestStructure({ wide }, SMALL))?.bound).toBe('array');
		// depth: root = 1; 4 levels pass, 5 are refused
		expect(at(() => assertRequestStructure({ a: { b: { c: 1 } } }, SMALL))).toBeNull();
		expect(at(() => assertRequestStructure({ a: { b: { c: { d: 1 } } } }, SMALL))?.bound).toBe(
			'depth',
		);
		// nodes: five arrays of 10 under one object = 1 + 5 + 50 > 50
		const many = {
			a: Array(10).fill(1),
			b: Array(10).fill(1),
			c: Array(10).fill(1),
			d: Array(10).fill(1),
			e: Array(10).fill(1),
		};
		expect(at(() => assertRequestStructure(many, SMALL))?.bound).toBe('nodes');
		// string bytes: values AND keys, in UTF-8 (a 2-byte letter counts 2)
		expect(at(() => assertRequestStructure({ k: 'a'.repeat(99) }, SMALL))).toBeNull();
		expect(at(() => assertRequestStructure({ k: 'a'.repeat(100) }, SMALL))?.bound).toBe(
			'string_bytes',
		);
		expect(at(() => assertRequestStructure({ k: 'ñ'.repeat(50) }, SMALL))?.bound).toBe(
			'string_bytes',
		);
		expect(at(() => assertRequestStructure({ ['k'.repeat(101)]: 1 }, SMALL))?.bound).toBe(
			'string_bytes',
		);
	});

	test('2b. payload bags: depth only inside `data` and the `options` values; their structural facts charged', () => {
		const text = 'A'.repeat(500);
		const wide = Array(11).fill(1);
		// inside the payload: no string, array or node bound…
		expect(
			refusalOf(() => assertRequestStructure({ options: { image: text, other: text } }, SMALL)),
		).toBeNull();
		expect(
			refusalOf(() => assertRequestStructure({ options: { ar_locators: wide } }, SMALL)),
		).toBeNull();
		const deep = { ...SMALL, maxDepth: 6 };
		expect(
			refusalOf(() =>
				assertRequestStructure({ data: { changed_data: [{ value: wide, text }] } }, deep),
			),
		).toBeNull();
		expect(refusalOf(() => assertRequestStructure({ data: wide }, SMALL))).toBeNull();
		// …but DEPTH is (root 1, bag 2: `{data:{a:{b:{c:1}}}}` puts `1` at depth 5)
		expect(refusalOf(() => assertRequestStructure({ data: { a: { b: 1 } } }, SMALL))).toBeNull();
		expect(
			refusalOf(() => assertRequestStructure({ data: { a: { b: { c: 1 } } } }, SMALL))?.bound,
		).toBe('depth');
		expect(refusalOf(() => assertRequestStructure({ options: { k: [[[1]]] } }, SMALL))?.bound).toBe(
			'depth',
		);
		// the structural facts stay charged: the options key COUNT and NAMES (zod iterates them)…
		const manyKeys: Record<string, number> = {};
		for (let index = 0; index < 11; index += 1) manyKeys[`k${index}`] = index;
		expect(refusalOf(() => assertRequestStructure({ options: manyKeys }, SMALL))?.bound).toBe(
			'array',
		);
		expect(
			refusalOf(() => assertRequestStructure({ options: { ['k'.repeat(101)]: 1 } }, SMALL))?.bound,
		).toBe('string_bytes');
		// …and the save loop's own fan-out, the changed_data LENGTH
		expect(
			refusalOf(() => assertRequestStructure({ data: { changed_data: wide } }, SMALL))?.bound,
		).toBe('array');
		// a payload bag is the ROOT's only: a nested `data`/`options` is structure
		expect(
			refusalOf(() => assertRequestStructure({ source: { data: { k: text } } }, SMALL))?.bound,
		).toBe('string_bytes');
	});

	test('2c. the engine’s own largest legitimate bodies pass the shipped limits', () => {
		const limits = requestStructureLimits();
		// a profile's whole permission matrix (component_security_access set_data)
		const matrix = (
			securityAccessSample as { datalist: { tipo: string; section_tipo: string }[] }
		).datalist.map((entry) => ({ tipo: entry.tipo, section_tipo: entry.section_tipo, value: 2 }));
		expect(matrix.length).toBeGreaterThan(10_000);
		const profileSave = {
			action: 'save',
			dd_api: 'dd_core_api',
			source: {
				tipo: 'dd774',
				section_tipo: 'dd234',
				section_id: '1',
				model: 'component_security_access',
			},
			data: { changed_data: [{ action: 'set_data', key: 0, value: matrix }] },
		};
		expect(
			refusalOf(() => assertRequestStructure(JSON.parse(JSON.stringify(profileSave)), limits)),
		).toBeNull();
		// a thesaurus parent's every child (dd_ts_api save_order)
		const children = Array.from({ length: 5000 }, (_, index) => ({
			section_tipo: 'test52',
			section_id: String(index + 1),
		}));
		const saveOrder = {
			action: 'save_order',
			dd_api: 'dd_ts_api',
			options: { ar_locators: children },
		};
		expect(refusalOf(() => assertRequestStructure(saveOrder, limits))).toBeNull();
		// a long transcription (a text_area value past the 4 MiB string budget)
		const transcription = {
			action: 'save',
			data: { changed_data: [{ action: 'update', key: 0, value: 'x'.repeat(5 * 1024 * 1024) }] },
		};
		expect(refusalOf(() => assertRequestStructure(transcription, limits))).toBeNull();
	});

	test('2d. an options budget is an OWN key: Object.prototype names are ordinary keys', () => {
		for (const key of ['constructor', 'toString', '__proto__', 'valueOf']) {
			expect(optionsKeyBudget(key), key).toBe(SCALAR_BOUNDS.optionsBytes);
		}
		const bag = JSON.parse(`{"constructor":"${'a'.repeat(SCALAR_BOUNDS.optionsBytes + 1)}"}`);
		expect(boundedOptionsBag().safeParse(bag).success).toBe(false);
		expect(optionsKeyBudget('image')).toBeGreaterThan(SCALAR_BOUNDS.optionsBytes);
	});

	test('3. the walk costs the policy, not the body: 1M and 4M elements are refused alike, at once', () => {
		const limits = requestStructureLimits();
		const time = (size: number): number => {
			const body = {
				action: 'read',
				sqo: { section_tipo: 'x', filter: { $and: Array(size).fill(1) } },
			};
			const started = performance.now();
			expect(refusalOf(() => assertRequestStructure(body, limits))?.bound).toBe('array');
			return performance.now() - started;
		};
		time(10_000); // warm
		const small = time(1_000_000);
		const large = time(4_000_000);
		// O(limit): both are a single width check. Generous absolute ceiling (zod took ~6 s).
		expect(large).toBeLessThan(1000);
		expect(small).toBeLessThan(1000);
		// and a wide-but-flat body at the node bound is visited in O(nodes)
		const flat = { a: Array(limits.maxArray).fill(1) };
		const started = performance.now();
		assertRequestStructure(flat, limits);
		expect(performance.now() - started).toBeLessThan(1000);
	});

	test('4. THE REAL DOOR: an 8 MiB body of 4M numbers is refused typed, in bounded time and memory', async () => {
		const { handleRequest } = await import('../../src/server.ts');
		const cookie = liveCookie();
		const four = `${'1,'.repeat(4_000_000 - 1)}1`;
		const bodies = {
			and: `{"action":"read","dd_api":"dd_core_api","sqo":{"section_tipo":"test3","filter":{"$and":[${four}]}}}`,
			select: `{"action":"read","dd_api":"dd_core_api","sqo":{"section_tipo":"test3","select":[${four}]}}`,
			pins: `{"action":"read","dd_api":"dd_core_api","sqo":{"section_tipo":"test3","filter_by_locators":[${four}]}}`,
			// z.unknown subtrees: no schema .max() can reach them — only the walk does
			// (the changed_data LENGTH is structure: the save loop's own fan-out)
			data: `{"action":"save","dd_api":"dd_core_api","data":{"changed_data":[${four}]}}`,
			props: `{"action":"read","dd_api":"dd_core_api","source":{"properties":{"x":[${four}]}}}`,
		};
		for (const [name, body] of Object.entries(bodies)) {
			expect(body.length, name).toBeLessThan(8 * 1024 * 1024);
			Bun.gc(true);
			const rssBefore = process.memoryUsage().rss;
			const started = performance.now();
			const response = await handleRequest(post(body, cookie), CTX);
			const elapsed = performance.now() - started;
			const envelope = (await response.json()) as {
				error?: { code?: string; details?: { bound?: string } };
			};
			expect(envelope.error?.code, name).toBe('request.budget_exceeded');
			expect(envelope.error?.details?.bound, name).toBe('array');
			expect(response.status, name).toBe(400);
			// the old door: ~6 s and ~7 GB for `and`; the body read + JSON.parse is ~0.1 s / ~100 MB
			expect(elapsed, name).toBeLessThan(4000);
			expect(process.memoryUsage().rss - rssBefore, name).toBeLessThan(512 * 1024 * 1024);
		}
	});

	test('4b. an ordinary authenticated request still passes the door (control)', async () => {
		const { handleRequest } = await import('../../src/server.ts');
		const response = await handleRequest(
			post(JSON.stringify({ dd_api: 'dd_core_api', action: 'get_environment' }), liveCookie()),
			CTX,
		);
		expect(response.status).toBe(200);
	});

	test('4c. a DEAD session’s refused body answers auth.not_logged (the relogin path), never the budget', async () => {
		const { handleRequest } = await import('../../src/server.ts');
		const token = createSession(-1, 'root', true);
		destroySession(token);
		const and = `[${'1,'.repeat(2000)}1]`;
		const body = `{"action":"read","dd_api":"dd_core_api","sqo":{"section_tipo":"test3","filter":{"$and":${and}}}}`;
		const dead = (await (
			await handleRequest(post(body, `${SESSION_COOKIE}=${token}`), CTX)
		).json()) as {
			error?: { code?: string };
		};
		expect(dead.error?.code).toBe('auth.not_logged');
		// control: the same body on a LIVE session is the budget refusal
		const live = (await (await handleRequest(post(body, liveCookie()), CTX)).json()) as {
			error?: { code?: string; details?: { bound?: string } };
		};
		expect(live.error?.code).toBe('request.budget_exceeded');
		expect(live.error?.details?.bound).toBe('array');
	});

	test('4f. the UNTYPED keys reach their handler’s contract through the door, never request.invalid_rqo', async () => {
		const { handleRequest } = await import('../../src/server.ts');
		const { rqoSchema } = await import('../../src/core/concepts/rqo.ts');
		// the schema admits any type for the three (their handlers judge them)
		expect(
			rqoSchema.safeParse({
				action: 'x',
				dd_api: 'dd_core_api',
				mcp_session_id: null,
				process_id: 7,
				update_rate: 'x',
			}).success,
		).toBe(true);
		const token = createSession(-1, 'root', true);
		tokens.push(token);
		const csrf = getSession(token)?.csrfToken ?? '';
		const send = async (rqo: Record<string, unknown>) => {
			const response = await handleRequest(
				post(JSON.stringify({ ...rqo, csrf_token: csrf }), `${SESSION_COOKIE}=${token}`),
				CTX,
			);
			return { response, text: await response.text() };
		};
		// a stale MCP client's null session id: the code its auto-recovery matches on.
		// The agent door is fail-closed (DEDALO_AGENT_HTTP_ENABLED) and offers the
		// assistant only when the catalog resolves a model: BUILD both, never borrow
		// the host's .env (green on a desk that enables it, red in the CI image).
		const saved = {
			enabled: process.env.DEDALO_AGENT_HTTP_ENABLED,
			models: process.env.DEDALO_AGENT_MODELS,
		};
		process.env.DEDALO_AGENT_HTTP_ENABLED = 'true';
		process.env.DEDALO_AGENT_MODELS = JSON.stringify([
			{
				id: 'zzbudget',
				label: 'zzbudget stub',
				provider: 'openai_compatible',
				model: 'zzbudget-native',
				endpoint: 'http://127.0.0.1:9/v1/chat/completions',
				egress: 'local',
			},
		]);
		let mcp: Awaited<ReturnType<typeof send>>;
		try {
			mcp = await send({
				action: 'mcp_proxy',
				dd_api: 'dd_mcp_api',
				options: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
				mcp_session_id: null,
			});
		} finally {
			for (const [key, value] of [
				['DEDALO_AGENT_HTTP_ENABLED', saved.enabled],
				['DEDALO_AGENT_MODELS', saved.models],
			] as const) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
		expect((JSON.parse(mcp.text) as { error?: { code?: string } }).error?.code).toBe(
			'mcp.session_invalid',
		);
		// a numeric process id: the process-status stream's own terminal chunk, not a JSON refusal
		const status = await send({
			action: 'get_process_status',
			dd_api: 'dd_diffusion_api',
			process_id: 123,
			update_rate: 'fast',
		});
		expect(status.text).not.toContain('request.invalid_rqo');
		expect(status.response.headers.get('content-type') ?? '').toContain('text/event-stream');
	});

	test('4e. the WORK bound reaches the wire at ALL THREE save doors: a 4M-item value passes the walk, the door refuses it', async () => {
		const { handleRequest } = await import('../../src/server.ts');
		const four = `${'1,'.repeat(4_000_000 - 1)}1`;
		const token = createSession(-1, 'root', true);
		tokens.push(token);
		const csrf = getSession(token)?.csrfToken ?? '';
		// temporal (WC-059 — never persisted), non-record (a synthetic search id —
		// never written), persisted (test3 record 1: refused BEFORE the write)
		for (const [door, address] of [
			['save.temporal', '"section_id":"tmp","is_temporal":true'],
			['save.non_record', '"section_id":"search_1"'],
			['save', '"section_id":1'],
		] as const) {
			const body =
				`{"action":"save","dd_api":"dd_core_api","csrf_token":"${csrf}",` +
				`"source":{"tipo":"test52","section_tipo":"test3",${address},"model":"component_input_text"},` +
				`"data":{"changed_data":[{"action":"set_data","key":0,"value":[${four}]}]}}`;
			expect(body.length).toBeLessThan(8 * 1024 * 1024);
			const started = performance.now();
			const response = await handleRequest(post(body, `${SESSION_COOKIE}=${token}`), CTX);
			const envelope = (await response.json()) as {
				error?: { code?: string; details?: { bound?: string } };
			};
			expect(envelope.error?.code, door).toBe('request.budget_exceeded');
			expect(envelope.error?.details?.bound, door).toBe('work');
			expect(response.status, door).toBe(400);
			expect(performance.now() - started, door).toBeLessThan(4000);
		}
	});

	test('5a. the work budget: charges accumulate per request; past it the typed refusal', () => {
		const budget = new RequestBudget(100);
		runWithRequestBudget(budget, () => {
			chargeRequestBudget(60, 'leg');
			chargeRequestBudget(40, 'leg');
			expect(budget.spent).toBe(100);
			expect(refusalOf(() => chargeRequestBudget(1, 'leg'))).toEqual({
				code: 'request.budget_exceeded',
				bound: 'work',
			});
		});
		// a bad charge is a programming error, never "free"
		expect(refusalOf(() => budget.charge(Number.NaN, 'leg'))?.code).toBe('internal.invariant');
		expect(refusalOf(() => budget.charge(-1, 'leg'))?.code).toBe('internal.invariant');
		// outside a request there is no caller to bound
		expect(currentRequestBudget()).toBeUndefined();
		expect(refusalOf(() => chargeRequestBudget(10 ** 12, 'outside'))).toBeNull();
	});

	test('5b. concurrent requests never share a budget or a memo', async () => {
		let computed = 0;
		const compute = async (): Promise<number> => {
			computed += 1;
			await Bun.sleep(1);
			return computed;
		};
		const one = new RequestBudget(10);
		const two = new RequestBudget(10);
		const run = (budget: RequestBudget) =>
			runWithRequestBudget(budget, async () => {
				chargeRequestBudget(6, 'leg');
				await Bun.sleep(2);
				const first = await memoizedInRequest('k', compute);
				const again = await memoizedInRequest('k', compute);
				expect(again).toBe(first);
				return currentRequestBudget();
			});
		const [seenOne, seenTwo] = await Promise.all([run(one), run(two)]);
		expect(seenOne).toBe(one);
		expect(seenTwo).toBe(two);
		expect(one.spent).toBe(6);
		expect(two.spent).toBe(6);
		// one computation per request, never one shared across them
		expect(computed).toBe(2);
	});

	test('5c. DETACHED work (a job a handler submits) leaves the request’s budget and memo', async () => {
		const budget = new RequestBudget(10);
		let computed = 0;
		const compute = async (): Promise<number> => ++computed;
		const seen = await runWithRequestBudget(budget, async () => {
			await memoizedInRequest('k', compute);
			// the one detach door every job and worker uses (db/postgres.ts)
			return runDetachedFromTransaction(async () => {
				await Bun.sleep(1);
				chargeRequestBudget(10 ** 12, 'job'); // no caller to bound: a no-op
				await memoizedInRequest('k', compute); // recomputed, never the request's answer
				return currentRequestBudget();
			});
		});
		expect(seen).toBeUndefined();
		expect(budget.spent).toBe(0);
		expect(computed).toBe(2);
	});

	test('5d. the post-COMMIT obligation drain leaves the budget: a committed write’s mirrors are never refused', async () => {
		const budget = new RequestBudget(10);
		let drained: { budget: unknown; ran: boolean } = { budget: 'unset', ran: false };
		await runWithRequestBudget(budget, () =>
			withTransaction(async () => {
				await sql`SELECT 1`;
				registerCommitAction(() => {
					// a mirror recompute that would blow the request's budget
					chargeRequestBudget(10 ** 9, 'observer.recompute');
					drained = { budget: currentRequestBudget(), ran: true };
				});
			}),
		);
		expect(drained).toEqual({ budget: undefined, ran: true });
		expect(budget.spent).toBe(0);
	});

	test('5e. the request MEMO holds only write-invariant answers: every memo site is enumerated with its reason', () => {
		// request_budget.ts header: a memoized answer must be one no write inside the
		// request can change, under a key naming every input. A new memo site is a
		// claim to review — it adds a row here with that claim.
		// One row per CALL SITE: file, door (the two wrappers or the RequestBudget
		// methods), the memo key's literal prefix — and the reason names that prefix.
		const MEMO_SITES: Record<string, string> = {
			'src/core/relations/request_config/from_rqo.ts memoizedInRequest request_config.parent_targets':
				'request_config.parent_targets: a parent’s configured targets, ontology-derived (no record write changes them); key = parent tipo + section, principal-independent (the grant is judged before the memo is read)',
			'src/core/relations/request_config/from_rqo.ts memoizedInRequest request_config.declared_modes':
				'request_config.declared_modes: the modes an owner’s OWN config declares per ddo tipo (RCZ-006), ontology-derived (no record write changes them); key = owner tipo + section + mode + kind; one request = one principal',
			'src/core/relations/request_config/target_memo.ts memoizedInRequest relations.target_sections':
				'relations.target_sections: a component’s configured targets at one source section (RCZ-091, RDA-1786), ontology-derived (no record write changes them); key = component + source section, principal-independent (each target’s grant is judged after the memo is read)',
			'src/core/search/component_key.ts memoizedForOwner search.hop_floor':
				'search.hop_floor: the pairs a hop’s subdatum floor admits (RDA-034; ontology + profile derived, no record write changes them); owner = the search scope (one principal, one search), key = the whole hop chain and each hop’s sources',
			'src/core/search/component_key.ts memoizedForOwner search.hop_raising':
				'search.hop_raising: the source sections where the caller reads a hop component on a basis that raises its children (grant + profile derived, no record write changes them); owner = the search scope (one principal, one search), key = the whole hop chain and each hop’s sources',
			'src/core/search/component_key.ts memoizedForOwner search.hop_shown':
				'search.hop_shown: the pairs of the show slot of a hop component’s config (WC-2026-12-30-link-targets-not-project-scoped; ontology + profile derived, no record write changes them); owner = the search scope (one principal, one search), key = the whole hop chain and each hop’s sources',
			'src/core/relations/datalist.ts memoizedForOwner datalist.listing':
				'datalist.listing: what names one option list per READ EMISSION (RDA-229): its request_config sources and its search statement, ontology + profile derived; owner = the emission (one read, one principal), key = component + owner section + lang, plus the owning record when a component_data filter reads it (that record is loaded once per read, so its value does not move inside one emission); the list itself keeps its own generations, captured with it',
			'src/core/relations/datalist.ts memoizedForOwner datalist.build':
				'datalist.build: one option list per READ EMISSION (RCZ-089) — owner = the emission (one read, one principal), key = the global cache key (component, owner section, lang, label/hide ddos, the enumeration statements the assembler renders for this caller); every row of one read shows the list its first row built, even when a concurrent write kept it out of the global memo',
			'src/core/search/conform.ts memoizedForOwner root':
				'root: the sections of the search mains granted for a root component (ontology + profile derived); owner = the search scope (fixed mains, one principal), key = component',
			'src/core/search/conform.ts memoizedForOwner relation':
				'relation: the relation-component verdict of one section (ontology + profile derived); owner = the scope or hop floor object, key = section',
			'src/core/search/conform.ts memoizedForOwner explicit':
				'explicit: a from_component grant (ontology + profile derived); owner = the scope or hop floor object, key = section + component',
		};
		const root = join(import.meta.dir, '..', '..');
		const found: string[] = [];
		for (const pattern of ['src/**/*.ts', 'tools/**/*.ts']) {
			for (const file of new Bun.Glob(pattern).scanSync({ cwd: root })) {
				if (file === 'src/core/api/request_budget.ts') continue;
				for (const site of memoSitesIn(readFileSync(join(root, file), 'utf8'))) {
					found.push(`${file} ${site}`);
				}
			}
		}
		// every call site counted (a second site of one key is a second row to review)
		expect(found.sort()).toEqual(Object.keys(MEMO_SITES).sort());
		for (const [site, reason] of Object.entries(MEMO_SITES)) {
			expect(reason.length).toBeGreaterThan(40);
			expect(reason.startsWith(`${site.split(' ').at(-1)}:`)).toBe(true);
		}
		// planted control: both wrappers and both methods are seen, a commented-out one is not,
		// an unreadable key is named as such
		expect(
			memoSitesIn(
				[
					'memoizedInRequest(`a.b\\u0000${x}`, f);',
					'memoizedForOwner(o, `c\\u0000${y}`, f);',
					'budget.memoized(`d`, f); budget.memoizedFor(o, key, f);',
					'// memoizedInRequest(`hidden`, f);',
					'memoizedInRequest(k, () => f(`decoy`));',
				].join('\n'),
			).sort(),
		).toEqual([
			'.memoized d',
			'.memoizedFor <unresolved key>',
			'memoizedForOwner c',
			'memoizedInRequest <unresolved key>',
			'memoizedInRequest a.b',
		]);
	});

	test('6. the charging sites are WIRED: the DERIVED census equals the declared set (floor + controls)', () => {
		// Each leg of request_fanout_linear_native / leg 4e measures one site's OUTCOME;
		// this census is the floor under them. It is DERIVED from the code (comments
		// stripped — a commented-out charge is no charge): a deleted site, or a new one
		// not declared here, is red.
		const SITES = new Set([
			'src/core/api/handlers/dd_core_api/save.ts dd_core_api.${door}.changed_data',
			'src/core/section/record/save_admission.ts save_component.change_weight',
			'src/core/section/record/temporal.ts temporal.literal_mint',
			// WC-059 addendum 2026-12-22: the origin record's stored items, before they are indexed
			'src/core/section/record/temporal_origin.ts temporal.origin_baseline',
			// RCZ-001 follow-up: an index window is a backlink scan (item page / flat cell)
			'src/core/relations/models/relation_index.ts relation_index.scan',
			'src/core/relations/locator_source.ts relation_index.cell_scan',
			// RDA-168: a children page costs its whole sibling set
			'src/core/relations/children.ts children.sibling_set',
			'src/core/relations/request_config/explicit.ts request_config.get_ddo_map',
			'src/core/relations/request_config/from_rqo.ts request_config.ddo_map',
			'src/core/relations/request_config/from_rqo.ts request_config.parent_targets',
			// Phase C2 Z3 (RCZ-006): the ModeJudge's own-config build
			'src/core/relations/request_config/from_rqo.ts request_config.declared_modes',
			'src/ai/mcp/tools/search.ts mcp.search.field_reference',
			// Phase C2 Z9 (RCZ-058): a label reference's scan; the saves of one tool call
			'src/ai/mcp/label_resolution.ts mcp.label_scan',
			'src/ai/mcp/save_weight.ts mcp.save_weight',
			'src/core/search/hop_scope.ts search.hop_scope',
			'src/core/relations/request_config/target_memo.ts relations.target_sections',
			// RDA-034: the subdatum floor's own build of the same config
			'src/core/search/component_key.ts search.hop_floor',
			// RCZ-001/005 remainder (owner ruling 2026-12-17): the emission weight + the inverse scan
			'src/core/resolve/emission_budget.ts emission.weight',
			// RDA-042: the bytes of the records a read loads and keeps
			'src/core/resolve/emission_budget.ts hydration.weight',
			'src/core/components/component_inverse/emit.ts inverse.scan',
			'src/core/search/conform.ts search.root_key',
			'src/core/search/conform.ts search.relation_leaf',
			// RDA-136/200: a granted component list, and the source sections it is written for
			'src/core/search/conform.ts search.relation_component_list',
			'src/core/search/builders/builder_referenced_by.ts search.referenced_by_sections',
			'src/core/search/conform.ts search.duplicate_aggregate',
			'src/core/search/builders/builder_references.ts search.references_hosts',
			// C1 RCY-130 (19ec81a9c1): the related-reads family's paged note marks + cells
			'src/core/components/component_text_area/tags_info.ts tags_info.notes',
			'src/core/components/component_text_area/tags_info.ts tags_info.terms',
			'src/core/resolve/related_sections.ts related_sections.cells',
			// C1 RCY-130 review folds: tags_persons charges its owner reads and its
			// candidates' labels before running them (1f2ae522cf); the relation-list
			// grid is weighed before it is read (cfa852123a)
			'src/core/components/component_text_area/tags_persons.ts tags_persons.owners',
			'src/core/components/component_text_area/tags_persons.ts tags_persons.labels',
			'src/core/resolve/relation_list.ts relation_list.cells',
			'tools/tool_posterframe/server/index.ts tool_posterframe.identifying_hits',
			// C10 (delta re-audit 2026-12-13): the tool targets door, the CSV
			// column map and the export's declared columns
			'src/core/tools/security.ts tool_request.targets',
			'tools/tool_import_dedalo_csv/server/index.ts tool_import_dedalo_csv.column_map',
			'src/diffusion/export/grid.ts export.ar_ddo_to_export',
			'tools/tool_import_rdf/server/rdf_import_run.ts tool_import_rdf.linked_lookup',
			// RDA-862: a propagated value weighs its items before the run is admitted
			'tools/tool_propagate_component_data/server/index.ts tool_propagate_component_data.value',
			'tools/tool_import_rdf/server/rdf_import_execute.ts tool_import_rdf.execute_ops',
			// Z4 RCZ-045: a component restore weighs the key's history before its pass
			'tools/tool_time_machine/server/tool_time_machine.ts tool_time_machine.apply_value.history',
			// Z10 RCZ-009: import_files weighs its files_data before the per-file loop
			'tools/tool_import_files/server/index.ts tool_import_files.files_data',
			'tools/tool_import_marc21/server/index.ts ${TOOL_NAME}.files_data',
			// Z2 RCZ-016: identify_by_image weighs its compare scope before the grant loop
			'src/core/api/handlers/dd_identify_api.ts identify.scope',
			// RDA-935: the value lists of two records, before they are compared
			'src/core/identify/value_windows.ts identify.compare',
			// Z2 RCZ-073: a stored locator list's read-time scope, per distinct record
			'src/core/security/record_scope.ts record_scope.locators',
			// Z1 RCZ-013/014/021: the related graph's queries, its in-memory reach work
			// and the references page + labels, each before its work
			'src/core/relations/related.ts related.inverse_hop',
			// S3 fix lane (2026-12-23): a list cell's picks, a record's own filters, a breadcrumb node
			'src/core/relations/datalist.ts datalist.picks',
			'src/core/relations/request_config/own_config.ts request_config.record_filter',
			'src/core/resolve/dd_info.ts dd_info.node',
			// one ancestor level is read in chunks: one unit per record asked
			'src/core/resolve/dd_info.ts dd_info.ancestor_index',
			// the links a children write drops and adds, one unit each
			'src/core/relations/children_write.ts relation_children.write',
			// one unit per file the import names
			'tools/tool_import_zotero/server/index.ts ${TOOL_NAME}.files_data',
			// Z1, owner 2026-12-18: a complete (bidirectional) hop is charged by its rows
			'src/core/relations/related.ts related.inverse_rows',
			'src/core/relations/related.ts related.stored_hop',
			'src/core/relations/related.ts related.reach',
			'src/core/relations/related.ts related.references_page',
			'src/core/relations/related.ts related.references_scope',
			'src/core/relations/related.ts related.reference_labels',
			// Z1 RCZ-018: every forward relation target a flat cell resolves, at every depth
			'src/core/resolve/relation_list.ts relation_list.targets',
			// Z1 RCZ-022 / RCZ-018: the indexation grid's quote texts (by length) and rows,
			// and its relation cells (locators × children)
			'src/core/section/indexation_grid.ts indexation_grid.quote_text',
			'src/core/section/indexation_grid.ts indexation_grid.quote_row',
			'src/core/section/indexation_grid.ts indexation_grid.relation_cell',
			// Z1 RCZ-011: the coins-by-period widget's thesaurus load, flatten rows, term labels
			'src/core/components/component_info/widgets/numisdata/get_coins_by_period.ts get_coins_by_period.thesaurus_rows',
			'src/core/components/component_info/widgets/numisdata/get_coins_by_period.ts get_coins_by_period.term_row',
			'src/core/components/component_info/widgets/numisdata/get_coins_by_period.ts get_coins_by_period.term_labels',
			// Z8 RCZ-141: a tree node's link_children affordance probe, 64 child addresses = 1 unit
			'src/core/ts_object/ts_object.ts ts_object.link_children',
			// RDA-676: the branch a recursive indexation badge counts and its list is built from
			'src/core/relations/term_branch.ts term_branch.terms',
		]);
		const root = join(import.meta.dir, '..', '..');
		const found = new Set<string>();
		for (const pattern of ['src/**/*.ts', 'tools/**/*.ts']) {
			for (const file of new Bun.Glob(pattern).scanSync({ cwd: root })) {
				for (const label of chargeSitesIn(readFileSync(join(root, file), 'utf8'))) {
					found.add(`${file} ${label}`);
				}
			}
		}
		expect(found.size).toBeGreaterThanOrEqual(9);
		expect([...found].sort()).toEqual([...SITES].sort());
		// controls: the scanner sees a planted call, and not a commented-out one
		expect(chargeSitesIn("chargeRequestBudget(\n\tn * m,\n\t'trailing.comma',\n);")).toEqual([
			'trailing.comma',
		]);
		expect(chargeSitesIn("x; chargeRequestBudget(Math.max(1, n), 'planted.site');")).toEqual([
			'planted.site',
		]);
		expect(
			chargeSitesIn("// chargeRequestBudget(1, 'dead.site');\n/* chargeRequestBudget(1, 'x') */"),
		).toEqual([]);
		// a non-literal label is SEEN (and, undeclared, red); double quotes are read
		expect(chargeSitesIn('chargeRequestBudget(n, SITE_LABEL);')).toEqual(['<unresolved label>']);
		expect(chargeSitesIn("chargeRequestBudget?.(n, 'optional.call');")).toEqual(['optional.call']);
		expect(
			chargeSitesIn("import { chargeRequestBudget as charge } from './request_budget.ts';"),
		).toEqual(['<aliased binding>']);
		expect(chargeSitesIn('chargeRequestBudget(n, "double.quoted");')).toEqual(['double.quoted']);
		expect(
			chargeSitesIn('export function chargeRequestBudget(units: number, site: string) {}'),
		).toEqual([]);
		// the save door charges at all three of its doors (persisted, temporal, non-record)
		const core = readFileSync(join(root, 'src/core/api/handlers/dd_core_api/save.ts'), 'utf8');
		expect(core.match(/chargeChangedData\(dataPayload\.changed_data, '/g)?.length).toBe(3);
	});
});

/** The request-memo call sites in one file's code (comments stripped): `<door> <key prefix>`. */
function memoSitesIn(source: string): string[] {
	const code = stripComments(source);
	const sites: string[] = [];
	for (const match of code.matchAll(
		/(\bmemoizedInRequest|\bmemoizedForOwner|\.memoizedFor|\.memoized)\(/g,
	)) {
		const door = match[1] as string;
		// the KEY argument: 1st for memoizedInRequest/.memoized, 2nd for the owner doors
		const keyIndex = door === 'memoizedForOwner' || door === '.memoizedFor' ? 1 : 0;
		const key = callArguments(code, (match.index ?? 0) + match[0].length)[keyIndex]?.trim() ?? '';
		const prefix = /^`([A-Za-z_.]+)(?:\\u0000[^`]*)?`$/.exec(key) ?? /^'([A-Za-z_.]+)'$/.exec(key);
		sites.push(`${door} ${prefix?.[1] ?? '<unresolved key>'}`);
	}
	return sites;
}

/** The top-level arguments of a call whose `(` ends just before `from` (strings and nesting skipped). */
function callArguments(code: string, from: number): string[] {
	const args: string[] = [];
	let depth = 0;
	let quote: string | null = null;
	let current = '';
	for (let index = from; index < code.length; index += 1) {
		const char = code[index] as string;
		if (quote !== null) {
			current += char;
			if (char === '\\') {
				current += code[index + 1] ?? '';
				index += 1;
			} else if (char === quote) quote = null;
			continue;
		}
		if (char === "'" || char === '"' || char === '`') quote = char;
		else if ('([{'.includes(char)) depth += 1;
		else if (')]}'.includes(char)) {
			if (depth === 0) break;
			depth -= 1;
		} else if (char === ',' && depth === 0) {
			args.push(current);
			current = '';
			continue;
		}
		current += char;
	}
	args.push(current);
	return args;
}

/** The labels of every `chargeRequestBudget(<units>, '<label>')` call in `source` (comments stripped). */
function chargeSitesIn(source: string): string[] {
	const code = stripComments(source);
	const sites: string[] = [];
	// EVERY call token (the definition aside), optional calls included: one whose site
	// label is not a literal is named as such — unreadable is red, never invisible.
	for (const token of code.matchAll(/(function\s+)?\bchargeRequestBudget(?:\?\.)?\(/g)) {
		if (token[1] !== undefined) continue;
		const call = /^chargeRequestBudget(?:\?\.)?\(\s*[^'`";]*?,\s*(['`"])([^'`"]+)\1\s*,?\s*\)/.exec(
			code.slice(token.index ?? 0),
		);
		sites.push(call?.[2] ?? '<unresolved label>');
	}
	// an ALIASED binding (import or re-export `as`) would hide every call under it
	for (const _alias of code.matchAll(/\bchargeRequestBudget\s+as\s+[A-Za-z_$]/g)) {
		sites.push('<aliased binding>');
	}
	return sites;
}

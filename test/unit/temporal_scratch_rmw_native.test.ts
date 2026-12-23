/**
 * P2-10 — the temporal scratch's read-modify-write is ONE locked transaction, and
 * a store failure REFUSES the save (WC-079 addendum 2026-12-20).
 *
 * A scoped temporal RELATION save seeds its delta from the stored set (the client
 * ships only its current page), then writes the merged set back. Before:
 *   - the read and the UPSERT were separate statements, unlocked: two saves of
 *     one staging field each wrote base + their own pick, and the later one
 *     dropped the earlier one's (R1);
 *   - a failed READ answered "nothing stored", and the save REPLACED the stored
 *     set with the client's page — every staged pick gone, with a 200 (R2); a
 *     stored row that was not an array read as absent the same way (R4);
 *   - a failed WRITE was swallowed: the edit echoed as saved while the store kept
 *     the older value, restored as current by the next reload (R3).
 * The picks are JUDGED unlocked and STAGED under the address lock with a
 * compare-and-set on the base: a base that keeps moving under the save is
 * refused `resource.conflict` after the bounded re-judges, nothing written (R5).
 *
 * FAULT INJECTION at the store seam (temporal_store.ts, reached by the door
 * through its module namespace): a delayed read widens the interleaving window
 * deterministically (R1); a throwing read / write is the failure (R2, R3); a
 * planted string-scalar row is the corrupt state (R4; R4b: the get_data graft
 * refuses it too). R6 is the READER's own
 * DB call failing (the table held ACCESS EXCLUSIVE by another session, this read's
 * lock wait timed out): the registered authoritative reader
 * (engineering/authoritative_readers.json) throws, never answers "no row". R1–R5
 * are red on the pre-fix door; R6 pins the reader's own contract (it already
 * threw — the swallow was its caller's, which R2 proves gone). R7: the store's
 * best-effort TTL sweep, made to fail inside the staging transaction (its
 * target row held by another session, lock_timeout 200 ms), never rolls the
 * staged write back — it runs after COMMIT (red pre-fix: the swallowed failure
 * aborted the transaction and the COMMIT became a silent ROLLBACK). R8: the
 * address lock refuses to be taken outside a transaction. R9: a CONSUME
 * (clearTemporalScratch, the import tools') takes the address locks too, so it
 * waits for a staging save between its base read and its write — red pre-fix:
 * the consume deleted the row and the save re-inserted base + pick. Through `dispatchRqo`, against the REAL scratch table, under a
 * scope only this file uses (swept before and after); the picked locators are
 * test3 playground records (generic `test` TLD) — nothing is created.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { isInTransaction, sql, withTransaction } from '../../src/core/db/postgres.ts';
import * as store from '../../src/core/section/record/temporal_store.ts';
import { clearTemporalScratch } from '../../src/core/section/record/temporal_store.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup(); // beforeAll mints a root session: reset the store after the file

const SECTION = 'test3';
const PORTAL = 'test80'; // component_portal → test3
const LITERAL = 'test52'; // component_input_text
const SCOPE = 'tool_scratch_rmw_test';
const USER = -1;
const OTHER_USER = -2; // R7's expired row: another user's, the sweep's target

let tsContext: Record<string, unknown>;

const source = (over: Record<string, unknown>) => ({
	section_tipo: SECTION,
	section_id: 1, // the temporal host sentinel
	mode: 'edit',
	lang: 'lg-nolan',
	is_temporal: true,
	temporal_scope: SCOPE,
	...over,
});
const portal = () => source({ model: 'component_portal', tipo: PORTAL });

const pick = (sectionId: number) => ({
	type: 'dd151',
	section_tipo: SECTION,
	section_id: String(sectionId),
});

/** One relation insert through the save door; the client holds an EMPTY page. */
const insert = (sectionId: number) =>
	dispatchRqo(
		{
			action: 'save',
			dd_api: 'dd_core_api',
			source: portal(),
			data: { changed_data: [{ action: 'insert', id: null, value: pick(sectionId) }], entries: [] },
		} as unknown as Rqo,
		tsContext as never,
	);

const errorCode = (response: { body: unknown }) =>
	(response.body as { error?: { code?: string } }).error?.code ?? null;

/** The section ids the PORTAL's scratch row holds, sorted; null = no row. */
async function stored(): Promise<number[] | null> {
	const rows = (await sql.unsafe(
		`SELECT entries FROM dedalo_ts_temporal_scratch
		  WHERE user_id = $1 AND scope = $2 AND component_tipo = $3`,
		[USER, SCOPE, PORTAL],
	)) as { entries: unknown }[];
	if (rows.length === 0) return null;
	const entries = rows[0]?.entries;
	if (!Array.isArray(entries)) return [-1]; // a corrupt row, visible as such
	return entries.map((entry) => Number((entry as { section_id: unknown }).section_id)).sort();
}

/** The portal's scratch address, as the door derives it. */
const PORTAL_ADDRESS = {
	scope: SCOPE,
	sectionTipo: SECTION,
	componentTipo: PORTAL,
	lang: 'lg-nolan',
};

/** Run `during` while ANOTHER session holds the scratch table ACCESS EXCLUSIVE. */
async function whileScratchTableHeld<T>(during: () => Promise<T>): Promise<T> {
	let release = (): void => undefined;
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	let markHeld = (): void => undefined;
	const held = new Promise<void>((resolve) => {
		markHeld = resolve;
	});
	const holder = withTransaction(async () => {
		await sql.unsafe('LOCK TABLE dedalo_ts_temporal_scratch IN ACCESS EXCLUSIVE MODE');
		markHeld();
		await released;
	});
	await held;
	try {
		return await during();
	} finally {
		release();
		await holder;
	}
}

/** Seed the portal's stored set through the door itself, one pick at a time. */
async function seed(...sectionIds: number[]): Promise<void> {
	await clearTemporalScratch(USER, SCOPE);
	for (const id of sectionIds) {
		const response = await insert(id);
		expect(response.status, JSON.stringify(response.body)).toBe(200);
	}
	expect(await stored()).toEqual([...sectionIds].sort());
}

beforeAll(async () => {
	await assertTestDatabase('temporal_scratch_rmw_native');
	const token = createSession(USER, 'root', true);
	const session = getSession(token);
	tsContext = {
		requestId: 'temporal_scratch_rmw_native',
		clientIp: '127.0.0.1',
		session,
		csrfCandidate: session?.csrfToken ?? null,
		principal: await resolvePrincipal(USER),
	};
	await clearTemporalScratch(USER, SCOPE);
});

afterAll(async () => {
	await clearTemporalScratch(USER, SCOPE);
	await clearTemporalScratch(OTHER_USER, SCOPE);
});

describe('P2-10 the temporal scratch read-modify-write', () => {
	test('R1 two concurrent picks on one field both survive (the address lock serializes the RMW)', async () => {
		await seed(2);
		// widen the window: every base read waits before it answers
		const realRead = store.readTemporalScratch;
		const spy = spyOn(store, 'readTemporalScratch').mockImplementation(async (...args) => {
			const answer = await realRead(...args);
			await Bun.sleep(250);
			return answer;
		});
		let responses: { status: number; body: unknown }[];
		let reads = 0;
		try {
			responses = await Promise.all([insert(3), insert(4)]);
		} finally {
			reads = spy.mock.calls.length; // (mockRestore clears the record)
			spy.mockRestore();
		}
		// FLOOR: the fault seam was reached by both saves
		expect(reads).toBeGreaterThanOrEqual(2);
		for (const response of responses) {
			expect(response.status, JSON.stringify(response.body)).toBe(200);
		}
		expect(await stored(), 'a concurrent pick was dropped (lost update)').toEqual([2, 3, 4]);
	}, 30_000);

	test('R2 a failed base read refuses the save — the stored set is never replaced by the page', async () => {
		await seed(2, 3);
		const spy = spyOn(store, 'readTemporalScratch').mockImplementation(async () => {
			throw new Error('temporal_scratch_rmw_native: planted read failure');
		});
		let response: { status: number; body: unknown };
		let reads = 0;
		try {
			response = await insert(4);
		} finally {
			reads = spy.mock.calls.length;
			spy.mockRestore();
		}
		expect(reads).toBe(1);
		expect(response.status).toBeGreaterThanOrEqual(400);
		expect(errorCode(response)).not.toBeNull();
		expect(await stored(), 'the staged picks were replaced by the client page').toEqual([2, 3]);
	}, 30_000);

	test('R3 a failed write refuses the save — never echoed as saved', async () => {
		await seed(2);
		const spy = spyOn(store, 'writeTemporalScratch').mockImplementation(async () => {
			throw new Error('temporal_scratch_rmw_native: planted write failure');
		});
		let relation: { status: number; body: unknown };
		let literal: { status: number; body: unknown };
		let writes = 0;
		try {
			relation = await insert(3);
			literal = await dispatchRqo(
				{
					action: 'save',
					dd_api: 'dd_core_api',
					source: source({ model: 'component_input_text', tipo: LITERAL, lang: 'lg-eng' }),
					data: {
						changed_data: [
							{ action: 'set_data', id: null, value: [{ lang: 'lg-eng', value: 'kept?' }] },
						],
						entries: [{ lang: 'lg-eng', value: 'kept?' }],
					},
				} as unknown as Rqo,
				tsContext as never,
			);
		} finally {
			writes = spy.mock.calls.length;
			spy.mockRestore();
		}
		expect(writes).toBe(2);
		expect(relation.status).toBeGreaterThanOrEqual(400);
		expect(literal.status).toBeGreaterThanOrEqual(400);
		expect(await stored()).toEqual([2]);
	}, 30_000);

	test('R4 a stored row that is not an array is refused, never read as "nothing stored"', async () => {
		await seed(2);
		await assertTestDatabase('temporal_scratch_rmw_native R4 plant');
		await sql.unsafe(
			`UPDATE dedalo_ts_temporal_scratch SET entries = to_jsonb($4::text)
			  WHERE user_id = $1 AND scope = $2 AND component_tipo = $3`,
			[USER, SCOPE, PORTAL, '[{"section_tipo":"test3","section_id":"2"}]'],
		);
		expect(await stored()).toEqual([-1]); // FLOOR: the planted row is a string scalar
		const response = await insert(3);
		expect(response.status).toBeGreaterThanOrEqual(400);
		expect(await stored(), 'the corrupt row was overwritten by the client page').toEqual([-1]);
		// R4b — the READ graft (get_data) refuses the same row loudly: a string
		// scalar is a codec regression, never "the user staged nothing"
		const read = await dispatchRqo(
			{
				action: 'read',
				dd_api: 'dd_core_api',
				source: { ...portal(), action: 'get_data' },
			} as unknown as Rqo,
			tsContext as never,
		);
		expect(read.status).toBeGreaterThanOrEqual(500);
		expect(errorCode(read)).toBe('internal.invariant');
	}, 30_000);

	test('R5 a base that moves under every locked re-read is refused resource.conflict — nothing staged', async () => {
		await seed(2);
		const realRead = store.readTemporalScratch;
		// the LOCKED re-read (inside the staging transaction) always sees another set
		const spy = spyOn(store, 'readTemporalScratch').mockImplementation(async (...args) => {
			const answer = await realRead(...args);
			return isInTransaction() ? [...(answer ?? []), pick(9)] : answer;
		});
		let response: { status: number; body: unknown };
		let reads = 0;
		try {
			response = await insert(3);
		} finally {
			reads = spy.mock.calls.length;
			spy.mockRestore();
		}
		expect(reads).toBe(6); // 3 attempts × (judge + locked re-read)
		expect(errorCode(response)).toBe('resource.conflict');
		expect(await stored()).toEqual([2]);
	}, 30_000);

	test('R6 the reader itself: its database call failing THROWS — never "no row"', async () => {
		await seed(2);
		// FLOOR: readable, the door answers the seeded row
		expect(await store.readTemporalScratch(USER, PORTAL_ADDRESS)).toHaveLength(1);
		await expect(
			whileScratchTableHeld(() =>
				withTransaction(async () => {
					await sql.unsafe(`SET LOCAL lock_timeout = '200ms'`);
					return store.readTemporalScratch(USER, PORTAL_ADDRESS);
				}),
			),
		).rejects.toThrow(/lock timeout/i);
		expect(await stored()).toEqual([2]);
	}, 30_000);

	test('R7 a failing TTL sweep never rolls back the staged write it follows (it runs after COMMIT)', async () => {
		await clearTemporalScratch(USER, SCOPE);
		await clearTemporalScratch(OTHER_USER, SCOPE);
		await assertTestDatabase('temporal_scratch_rmw_native R7 plant');
		// an EXPIRED row of another user — the sweep's target — held FOR UPDATE by
		// another session: inside the staging transaction (lock_timeout 200 ms) the
		// sweep's DELETE fails, and a swallowed failure there aborts the transaction
		await sql.unsafe(
			`INSERT INTO dedalo_ts_temporal_scratch
			   (user_id, scope, section_tipo, component_tipo, lang, entries, updated_at)
			 VALUES ($1, $2, $3, $4, 'lg-nolan', '[]'::jsonb, now() - make_interval(hours => $5))`,
			[OTHER_USER, SCOPE, SECTION, PORTAL, store.TEMPORAL_SCRATCH_TTL_HOURS * 10],
		);
		let release = (): void => undefined;
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		let markHeld = (): void => undefined;
		const held = new Promise<void>((resolve) => {
			markHeld = resolve;
		});
		const holder = withTransaction(async () => {
			await sql.unsafe(
				'SELECT 1 FROM dedalo_ts_temporal_scratch WHERE user_id = $1 AND scope = $2 FOR UPDATE',
				[OTHER_USER, SCOPE],
			);
			markHeld();
			await released;
		});
		await held;
		const releaseLater = setTimeout(release, 1_000); // the post-COMMIT sweep waits for it
		try {
			const written = await withTransaction(async () => {
				await sql.unsafe(`SET LOCAL lock_timeout = '200ms'`);
				return store.writeTemporalScratch(USER, PORTAL_ADDRESS, [pick(3)]);
			});
			expect(written).toBe(true);
		} finally {
			clearTimeout(releaseLater);
			release();
			await holder;
		}
		expect(await stored(), 'the staged write was rolled back with the sweep').toEqual([3]);
		// and the sweep still ran — after COMMIT, without the save's lock_timeout
		const expired = (await sql.unsafe(
			'SELECT count(*)::int AS n FROM dedalo_ts_temporal_scratch WHERE user_id = $1 AND scope = $2',
			[OTHER_USER, SCOPE],
		)) as { n: number }[];
		expect(expired[0]?.n).toBe(0);
		await clearTemporalScratch(USER, SCOPE);
	}, 30_000);

	test('R8 the address lock refuses to be taken outside a transaction (it would release at once)', async () => {
		expect(isInTransaction()).toBe(false);
		const outside = await store.lockTemporalScratchAddress(USER, PORTAL_ADDRESS).then(
			() => null,
			(error: unknown) => (error as { code?: string }).code ?? 'uncoded',
		);
		expect(outside).toBe('internal.invariant');
		// inside one it is taken (and released at COMMIT)
		await withTransaction(() => store.lockTemporalScratchAddress(USER, PORTAL_ADDRESS));
	});

	test('R9 a consume waits for the staging save holding the address — it never lands between its read and its write', async () => {
		await clearTemporalScratch(USER, SCOPE);
		await store.writeTemporalScratch(USER, PORTAL_ADDRESS, [pick(1)]); // the committed base
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let readBase!: () => void;
		const baseRead = new Promise<void>((resolve) => {
			readBase = resolve;
		});
		// the staging save's shape: lock, read the base, … write base + pick, COMMIT
		const staging = withTransaction(async () => {
			await store.lockTemporalScratchAddress(USER, PORTAL_ADDRESS);
			const base = (await store.readTemporalScratch(USER, PORTAL_ADDRESS)) ?? [];
			readBase();
			await gate;
			await store.writeTemporalScratch(USER, PORTAL_ADDRESS, [...base, pick(2)]);
		});
		await baseRead;
		let consumed = false;
		const consume = clearTemporalScratch(USER, SCOPE).then((count) => {
			consumed = true;
			return count;
		});
		try {
			await Bun.sleep(300);
			expect(consumed, 'the consume landed inside the staging read-modify-write').toBe(false);
		} finally {
			release();
			await staging;
		}
		expect(await consume).toBe(1);
		// pre-fix: the consume deleted the base, the save re-inserted base + pick — [1, 2] back
		expect(await stored()).toBeNull();
	}, 30_000);

	test('R11 two removes sent from one view remove the two records they named (RDA-225)', async () => {
		await seed(2, 3, 4, 5);
		type Entry = { id: number; section_id: unknown };
		const entriesOf = (response: { body: unknown }) =>
			(
				(
					response.body as { data: { data: { tipo?: string; entries?: Entry[] }[] } }
				).data.data.find((item) => item.tipo === PORTAL)?.entries ?? []
			).map((entry): [number, number] => [Number(entry.section_id), entry.id]);
		const view = async () => {
			const response = await dispatchRqo(
				{
					action: 'read',
					dd_api: 'dd_core_api',
					source: { ...portal(), action: 'get_data' },
				} as unknown as Rqo,
				tsContext as never,
			);
			expect(response.status, JSON.stringify(response.body)).toBe(200);
			return entriesOf(response);
		};
		const save = async (change: Record<string, unknown>) => {
			const response = await dispatchRqo(
				{
					action: 'save',
					dd_api: 'dd_core_api',
					source: portal(),
					data: { changed_data: [change], entries: [] },
				} as unknown as Rqo,
				tsContext as never,
			);
			expect(response.status, JSON.stringify(response.body)).toBe(200);
			return entriesOf(response);
		};
		const opened = await view();
		expect(opened.map(([record]) => record)).toEqual([2, 3, 4, 5]);
		const idOf = new Map(opened);
		await save({ action: 'remove', id: idOf.get(2), value: null });
		// the second tab still shows the first view
		const echo = await save({ action: 'remove', id: idOf.get(4), value: null });
		expect(await stored()).toEqual([3, 5]);
		const survivors: [number, number][] = [
			[3, idOf.get(3) as number],
			[5, idOf.get(5) as number],
		];
		expect(echo, 'the echo names the items as the store does').toEqual(survivors);
		expect(await view()).toEqual(survivors);
		// a new pick takes a free id, and one claimed twice stays with its holder
		await save({ action: 'insert', id: null, value: { ...pick(6), id: idOf.get(5) } });
		const after = await view();
		expect(after.slice(0, 2)).toEqual(survivors);
		expect(new Set(after.map(([, id]) => id)).size).toBe(3);
	}, 30_000);

	for (const [model, tipo] of [
		['component_select', 'test91'],
		['component_radio_button', 'test87'],
	] as const) {
		test(`R10 ${model}: the SECOND choice of a staging form is the one stored, echoed and read back (RDA-046)`, async () => {
			const address = { ...PORTAL_ADDRESS, componentTipo: tipo };
			const choice = source({ model, tipo });
			const itemsOf = (response: { body: unknown }) =>
				(
					(response.body as { data?: { data?: { tipo?: string; entries?: unknown[] }[] } }).data
						?.data ?? []
				).find((item) => item.tipo === tipo)?.entries ?? [];
			const targets = (items: unknown) =>
				(items as { section_id: unknown }[]).map((item) => Number(item.section_id));
			const readBack = () =>
				dispatchRqo(
					{
						action: 'read',
						dd_api: 'dd_core_api',
						source: { ...choice, action: 'get_data' },
					} as unknown as Rqo,
					tsContext as never,
				);
			// What the client sends: an `update` carrying the option, id = the held item's.
			const choose = (option: Record<string, unknown>, id: unknown, entries: unknown[]) =>
				dispatchRqo(
					{
						action: 'save',
						dd_api: 'dd_core_api',
						source: choice,
						data: { changed_data: [{ action: 'update', id, value: option }], entries },
					} as unknown as Rqo,
					tsContext as never,
				);
			const datalist = (
				(await readBack()).body as {
					data: { data: { tipo?: string; datalist?: { value: Record<string, unknown> }[] }[] };
				}
			).data.data.find((item) => item.tipo === tipo)?.datalist;
			const [first, second] = (datalist ?? []).map((option) => ({
				type: 'dd151',
				from_component_tipo: tipo,
				...option.value,
			}));
			if (first === undefined || second === undefined) throw new Error('two options needed');

			const picked = await choose(first, null, []);
			expect(picked.status, JSON.stringify(picked.body)).toBe(200);
			const held = itemsOf(picked) as { id?: unknown }[];
			expect(targets(held)).toEqual(targets([first]));

			const changed = await choose(second, held[0]?.id ?? null, held);
			expect(changed.status, JSON.stringify(changed.body)).toBe(200);
			expect(targets(itemsOf(changed)), 'echo').toEqual(targets([second]));
			expect(targets(await store.readTemporalScratch(USER, address)), 'stored').toEqual(
				targets([second]),
			);
			expect(targets(itemsOf(await readBack())), 'read back').toEqual(targets([second]));
		}, 30_000);
	}
});

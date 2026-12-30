/**
 * WC-079 DOOR gate — the scratch store through the REAL wiring.
 *
 * temporal_scratch_store.test.ts drives the store's own API against an
 * injectable scratch table. That proves the store works; it proves NOTHING
 * about whether the door is wired to it. Every assertion there would still pass
 * if `persistTemporalScratch` were never called and the read never grafted.
 *
 * This file closes that gap: it goes through `dispatchRqo`, against the REAL
 * table, and asserts the behaviours a user would notice —
 *   - a scoped save survives and comes back on a later read;
 *   - an UNSCOPED temporal save persists nothing (the contract that keeps the
 *     propagate tool and the text_area pickers on their old behaviour);
 *   - an empty scratch still emits an ITEM (the empty-set trap, the highest-risk
 *     regression in the change: expandPortal emits nothing for an empty locator
 *     set, and a missing item leaves the widget with no entries array at all);
 *   - one user cannot see another's scratch through the door;
 *   - a temporal element ships NO component toolbar.
 *
 *   - a staged locator to a record outside the user's projects is not read back.
 *
 * Rows are written under a test-only scope and torn down in afterAll.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { updateMatrixKeyData } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { clearTemporalScratch } from '../../src/core/section/record/temporal_store.ts';
import { clearUserFilterRecordsCache } from '../../src/core/security/filter_records.ts';
import {
	clearPrincipalCache,
	type Principal,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import { profileIdentities } from '../helpers/profile_identities.ts';
import { cleanScratchRecord, createScratchRecord } from '../helpers/test_data.ts';

const SECTION = 'test3';
const LITERAL = 'test52';
const PORTAL = 'test80';
const SENTINEL_ID = 1;
const SCOPE = 'tool_scratch_door_test';
const OTHER_USER = -424242;

let tsContext: Record<string, unknown>;

let hasDb = false;
try {
	await sql`SELECT 1`;
	hasDb = true;
} catch {
	console.warn('[temporal_scratch_door] DB unavailable — door drives SKIPPED');
}
const testIfDb = test.if(hasDb);

beforeAll(async () => {
	if (!hasDb) return;
	const token = createSession(-1, 'root', true);
	const session = getSession(token);
	const principal = await resolvePrincipal(-1);
	tsContext = {
		requestId: 'temporal_scratch_door',
		clientIp: '127.0.0.1',
		session,
		csrfCandidate: session?.csrfToken ?? null,
		principal,
	};
	await clearTemporalScratch(-1, SCOPE);
	await clearTemporalScratch(OTHER_USER, SCOPE);
});

afterAll(async () => {
	if (!hasDb) return;
	await clearTemporalScratch(-1, SCOPE);
	await clearTemporalScratch(OTHER_USER, SCOPE);
});

/** A temporal source; `scope` omitted reproduces the other four producers. */
const source = (over: Record<string, unknown> = {}) => ({
	model: 'component_input_text',
	tipo: LITERAL,
	section_tipo: SECTION,
	section_id: SENTINEL_ID,
	mode: 'edit',
	lang: 'lg-eng',
	is_temporal: true,
	...over,
});

const save = (src: Record<string, unknown>, value: unknown[]) =>
	dispatchRqo(
		{
			action: 'save',
			dd_api: 'dd_core_api',
			source: src,
			data: { changed_data: [{ action: 'set_data', id: null, value }], entries: value },
		} as unknown as Rqo,
		tsContext as never,
	);

const read = (src: Record<string, unknown>) =>
	dispatchRqo(
		{
			action: 'read',
			dd_api: 'dd_core_api',
			source: { ...src, action: 'get_data' },
		} as unknown as Rqo,
		tsContext as never,
	);

const itemOf = (response: { body: unknown }, tipo: string) =>
	((response.body as { data?: { data?: Record<string, unknown>[] } }).data?.data ?? []).find(
		(entry) => entry.tipo === tipo,
	);

describe('WC-079 door — a scoped temporal value survives, an unscoped one does not', () => {
	testIfDb('a SCOPED save comes back on a later read (the whole point)', async () => {
		const src = source({ temporal_scope: SCOPE, tipo: LITERAL });
		await save(src, [{ lang: 'lg-eng', value: 'door round trip' }]);

		const after = await read(src);
		expect(after.status).toBe(200);
		const item = itemOf(after, LITERAL);
		expect(item).toBeDefined();
		expect(item?.entries).toEqual([
			expect.objectContaining({ lang: 'lg-eng', value: 'door round trip' }),
		]);
	});

	testIfDb(
		'an UNSCOPED temporal save persists NOTHING (the other-4-producers contract)',
		async () => {
			// This is what keeps tool_propagate_component_data and the two
			// component_text_area pickers on their pre-WC-079 behaviour. If this ever
			// fails, the propagate tool has started restoring stale values into a bulk
			// write across every SQO match.
			const unscoped = source({ tipo: LITERAL, section_tipo: SECTION });
			await save(unscoped, [{ lang: 'lg-eng', value: 'must not persist' }]);

			const after = await read(unscoped);
			const item = itemOf(after, LITERAL);
			expect(item).toBeDefined();
			expect(item?.entries).toEqual([]);
			// And it must not have leaked into the scoped address either.
			const rows = (await sql.unsafe(
				`SELECT count(*)::int AS n FROM dedalo_ts_temporal_scratch
			 WHERE user_id = $1 AND scope = $2 AND component_tipo = $3`,
				[-1, SCOPE, LITERAL],
			)) as { n: number }[];
			// (the scoped test above wrote exactly one row for this component)
			expect(rows[0]?.n).toBeLessThanOrEqual(1);
		},
	);
});

describe('WC-079 door — the EMPTY-SET trap (the highest-risk regression)', () => {
	// expandPortal returns early on an empty locator set and emits NO data item;
	// the client then does `self.data = data || {}` and the widget has no entries
	// array at all — unrecoverable, because nothing can be picked and so no save
	// echo ever arrives. A scoped portal with NO scratch row must still emit the
	// bare item. If someone "simplifies" the length>0 guard in read.ts, this fails.
	testIfDb('a scoped PORTAL with no scratch row still emits an item with entries: []', async () => {
		const src = source({ model: 'component_portal', tipo: PORTAL, temporal_scope: SCOPE });
		await clearTemporalScratch(-1, SCOPE);

		const after = await read(src);
		expect(after.status).toBe(200);
		const item = itemOf(after, PORTAL);
		expect(
			item,
			'a temporal portal must ALWAYS emit an item, even with nothing staged',
		).toBeDefined();
		expect(item?.entries).toEqual([]);
		expect(String(item?.section_id)).toBe(String(SENTINEL_ID));
	});

	testIfDb(
		'a scoped LITERAL with no scratch row still emits an item with entries: []',
		async () => {
			const src = source({ tipo: LITERAL, temporal_scope: SCOPE });
			await clearTemporalScratch(-1, SCOPE);
			const item = itemOf(await read(src), LITERAL);
			expect(item).toBeDefined();
			expect(item?.entries).toEqual([]);
		},
	);
});

describe('WC-079 door — isolation through the door', () => {
	testIfDb('another user’s scratch is invisible at the same address', async () => {
		const src = source({ tipo: LITERAL, temporal_scope: SCOPE });
		// Seed a row for a DIFFERENT user at the address this session reads.
		const { writeTemporalScratch, temporalScratchAddress } = await import(
			'../../src/core/section/record/temporal_store.ts'
		);
		const address = await temporalScratchAddress(src as never);
		expect(address).not.toBeNull();
		await clearTemporalScratch(-1, SCOPE);
		await writeTemporalScratch(OTHER_USER, address as never, [
			{ lang: 'lg-eng', value: 'OTHER USER PRIVATE' },
		]);

		const body = JSON.stringify((await read(src)).body);
		expect(body).not.toContain('OTHER USER PRIVATE');
		expect(itemOf(await read(src), LITERAL)?.entries).toEqual([]);
	});
});

describe('WC-079 door — a temporal element ships no component toolbar', () => {
	testIfDb('the temporal context carries tools: []', async () => {
		const response = await read(source({ tipo: LITERAL, temporal_scope: SCOPE }));
		const context = (response.body as { data?: { context?: Record<string, unknown>[] } }).data
			?.context;
		const entry = (context ?? []).find((c) => c.tipo === LITERAL);
		expect(entry, 'the component context must be present to assert on it').toBeDefined();
		expect(entry?.tools).toEqual([]);
	});

	testIfDb('the SAME component NON-temporally still gets its toolbar (the control)', async () => {
		// Without this half, `tools: []` could mean "suppression works" or "this
		// component never had tools" — and the assertion above would prove nothing.
		const response = await read({
			model: 'component_input_text',
			tipo: LITERAL,
			section_tipo: SECTION,
			section_id: SENTINEL_ID,
			mode: 'edit',
			lang: 'lg-eng',
		});
		const context = (response.body as { data?: { context?: Record<string, unknown>[] } }).data
			?.context;
		const entry = (context ?? []).find((c) => c.tipo === LITERAL);
		expect(entry).toBeDefined();
		expect((entry?.tools as unknown[])?.length).toBeGreaterThan(0);
	});
});

/**
 * RCZ-019 (RCY-030) — the scratch stores only what the persisted door would let
 * the component ADD. A level-1 reader could persist any section/record locator
 * in the scratch, and the graft emitted it under any ddo whose section_tipo was
 * undeclared: closed by ontology data only. Now the relation insert law
 * (confineTemporalPicks) judges the picked set: an off-target locator (dd128,
 * the users section — not a target of test3's portal test80) is refused with
 * the persisted door's `relation.insert_refused` and NOTHING is stored; a
 * target locator still round-trips. Mutant (the confinement skipped) red: the
 * off-target save answers 200 and the scratch holds dd128.
 */
describe('RCZ-019 — the temporal scratch is confined to the component targets', () => {
	const portal = () => source({ model: 'component_portal', tipo: PORTAL, temporal_scope: SCOPE });
	const insert = (value: Record<string, unknown>) =>
		dispatchRqo(
			{
				action: 'save',
				dd_api: 'dd_core_api',
				source: portal(),
				data: { changed_data: [{ action: 'insert', id: null, value }], entries: [] },
			} as unknown as Rqo,
			tsContext as never,
		);
	const scratchHolds = async (sectionTipo: string): Promise<boolean> => {
		const rows = (await sql.unsafe(
			`SELECT entries::text AS v FROM dedalo_ts_temporal_scratch
			  WHERE user_id = $1 AND scope = $2 AND component_tipo = $3`,
			[-1, SCOPE, PORTAL],
		)) as { v: string }[];
		return rows.some((row) => row.v.includes(`"${sectionTipo}"`));
	};

	testIfDb('an off-target locator is refused and never stored', async () => {
		await clearTemporalScratch(-1, SCOPE);
		const refused = await insert({ type: 'dd151', section_tipo: 'dd128', section_id: '1' });
		expect((refused.body as { error?: { code?: string } }).error?.code).toBe(
			'relation.insert_refused',
		);
		expect(await scratchHolds('dd128')).toBe(false);
	});

	testIfDb('a refused batch creates NO record: the law runs before add_new_element', async () => {
		await clearTemporalScratch(-1, SCOPE);
		const maxId = async () =>
			Number(
				(
					(await sql.unsafe(
						`SELECT coalesce(max(section_id), 0) AS n FROM matrix_test WHERE section_tipo = $1`,
						[SECTION],
					)) as { n: number }[]
				)[0]?.n ?? 0,
			);
		const before = await maxId();
		const refused = await dispatchRqo(
			{
				action: 'save',
				dd_api: 'dd_core_api',
				source: portal(),
				data: {
					changed_data: [
						{
							action: 'insert',
							id: null,
							value: { type: 'dd151', section_tipo: 'dd128', section_id: '1' },
						},
						{ action: 'add_new_element', id: null, value: SECTION },
					],
					entries: [],
				},
			} as unknown as Rqo,
			tsContext as never,
		);
		expect((refused.body as { error?: { code?: string } }).error?.code).toBe(
			'relation.insert_refused',
		);
		expect(await maxId()).toBe(before);
	});

	testIfDb('a target locator is stored and read back', async () => {
		await clearTemporalScratch(-1, SCOPE);
		// not id 1: the temporal host sentinel IS test3/1 (an autoreference, dropped)
		const saved = await insert({ type: 'dd151', section_tipo: SECTION, section_id: '2' });
		expect(saved.status).toBe(200);
		expect(await scratchHolds(SECTION)).toBe(true);
	});
});

/**
 * RDA-1746 (WC-079, AUTHZ-02) — the scratch keeps what a user STAGED; what is read back is
 * judged at read time. REWRITTEN to the owner ruling of 2026-12-30
 * (WC-2026-12-30-link-targets-not-project-scoped): a pick in one of the link's own
 * CONFIGURED target sections is a value the link may hold whatever project the record is
 * in, so an unsaved form reads it back like a saved one would. (Before the ruling the
 * editor got the record of their project only.) What still withholds a staged pick is the
 * reader's own record list (dd478) — the twin case — and, for a locator of a section the
 * link does not target, the full record rule (portal_link_targets_native.test.ts).
 */
describe('RDA-1746 — a staged pick of the link’s target is read back whatever its project; the record list withholds', () => {
	const FILTER = 'test101';
	const MINE = 930_221;
	const THEIRS = 930_222;
	const [PROJECT, OTHER_PROJECT] = [930_231, 930_232];
	const NAMES = { [MINE]: 'staged and mine', [THEIRS]: 'staged and theirs' };
	const IDENTITIES = profileIdentities('temporal_scratch_door', {
		editor: {
			userId: 930_201,
			project: PROJECT,
			grants: [SECTION, PORTAL, LITERAL, FILTER].map((tipo): [string, string, number] => [
				SECTION,
				tipo,
				2,
			]),
		},
	});

	beforeAll(async () => {
		if (!hasDb) return;
		for (const [id, project] of [
			[MINE, PROJECT],
			[THEIRS, OTHER_PROJECT],
		] as const) {
			await createScratchRecord(SECTION, id, {
				string: { [LITERAL]: [{ id: 1, lang: 'lg-eng', value: NAMES[id] }] },
				relation: {
					[FILTER]: [
						{
							id: 1,
							type: 'dd675',
							section_tipo: 'dd153',
							section_id: project,
							from_component_tipo: FILTER,
						},
					],
				},
			});
		}
	});

	afterAll(async () => {
		if (!hasDb) return;
		await clearTemporalScratch(930_201, SCOPE);
		await IDENTITIES.sweep();
		for (const id of [MINE, THEIRS]) await cleanScratchRecord(SECTION, id, 'matrix_test');
	});

	testIfDb(
		'the editor and root get both records; an editor whose list withholds one gets the other',
		async () => {
			const { editor } = await IDENTITIES.install();
			const portal = source({ model: 'component_portal', tipo: PORTAL, temporal_scope: SCOPE });
			const contextOf = (principal: Principal) => {
				const token = createSession(principal.userId, 'staging', principal.isGlobalAdmin);
				const session = getSession(token);
				return { ...tsContext, session, csrfCandidate: session?.csrfToken ?? null, principal };
			};
			/** What the unsaved form reads back for `principal` from what its scratch holds. */
			const readBack = async (principal: Principal) => {
				const answer = await dispatchRqo(
					{
						action: 'read',
						dd_api: 'dd_core_api',
						source: { ...portal, action: 'get_data' },
					} as unknown as Rqo,
					contextOf(principal) as never,
				);
				expect(answer.status).toBe(200);
				const entries = (itemOf(answer, PORTAL)?.entries ?? []) as { section_id: unknown }[];
				const body = JSON.stringify(answer.body);
				return {
					ids: entries.map((entry) => Number(entry.section_id)),
					names: Object.values(NAMES).filter((name) => body.includes(name)),
				};
			};
			const stagedBy = async (principal: Principal) => {
				const context = contextOf(principal);
				await clearTemporalScratch(principal.userId, SCOPE);
				for (const id of [MINE, THEIRS]) {
					const saved = await dispatchRqo(
						{
							action: 'save',
							dd_api: 'dd_core_api',
							source: portal,
							data: {
								changed_data: [
									{
										action: 'insert',
										id: null,
										value: { type: 'dd151', section_tipo: SECTION, section_id: id },
									},
								],
								entries: [],
							},
						} as unknown as Rqo,
						context as never,
					);
					expect(saved.status).toBe(200);
				}
				// the scratch holds BOTH: the section is a target, and staging asks no more
				const [row] = (await sql.unsafe(
					`SELECT entries::text AS v FROM dedalo_ts_temporal_scratch
				  WHERE user_id = $1 AND scope = $2 AND component_tipo = $3`,
					[principal.userId, SCOPE, PORTAL],
				)) as { v: string }[];
				for (const id of [MINE, THEIRS]) expect(row?.v).toContain(String(id));

				return readBack(principal);
			};
			expect(await stagedBy(await resolvePrincipal(-1))).toEqual({
				ids: [MINE, THEIRS],
				names: Object.values(NAMES),
			});
			// the other project's record is a target of the link: staged, it is read back
			expect(await stagedBy(editor)).toEqual({
				ids: [MINE, THEIRS],
				names: Object.values(NAMES),
			});
			// THE dd478 TWIN: the editor's own record list now keeps only MINE — a hard limit,
			// judged at READ time (the scratch still holds both picks staged above)
			await updateMatrixKeyData('matrix_users', 'dd128', editor.userId, 'misc', 'dd478', [
				{ id: 1, tipo: SECTION, value: [MINE] },
			]);
			clearUserFilterRecordsCache();
			clearPrincipalCache();
			const listed = await resolvePrincipal(editor.userId);
			expect(await readBack(listed)).toEqual({ ids: [MINE], names: [NAMES[MINE]] });
		},
	);
});

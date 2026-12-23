/**
 * THE PAGE DOOR HOLDS THE RECORD SCOPE — WC-2026-10-27-start-deep-link-record-scope.
 *
 * The feature crawl: a project-scoped editor opening an out-of-project record
 * by URL (`?tipo=S&id=N`) got `start` 200 — the door checked the section grant
 * only — then an empty edit form whose inspector queried a null record. `start`
 * now asks principalCanAccessRecord for a SECTION deep link to an id >= 1, and
 * refuses with the page refusal (403 perm.denied + environment):
 *
 *   1. out-of-project record → 403 perm.denied, environment, nothing about the record;
 *   2. a missing id → the SAME status, code, message and body shape (no existence oracle);
 *   3. an in-scope record → 200, the context NAMES the record (section_id_selected
 *      inside its navigation, or section_id when pinned —
 *      WC-2026-11-09-start-deep-link-found-set-position);
 *   4. a record the persona just created → 200 (born in their project);
 *   5. the superuser on the out-of-project record → 200 (non-vacuity: it exists);
 *   6. a COMPONENT deep link to the record is gated the same way
 *      (WC-2026-10-28-start-component-deep-link-record-scope); id 0 stays untouched.
 *   7. no tipo in the URL → the superuser lands on Maintenance (dd88, T2-P03-a);
 *      anyone else on their dd1603 "Default section" when it names a section
 *      they may open (TODO-070); an ungranted or malformed one falls back.
 *
 * Situation `zzsrs` (scratch TLD, torn down): section zzsrs1, project-gated by
 * component_filter zzsrs3, one record in the persona's project and one outside.
 * The persona (user + profile at explicit ids) is minted and swept.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { deleteMatrixRecord } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import * as assembler from '../../src/core/search/sql_assembler.ts';
import {
	clearPermissionsCache,
	clearPrincipalCache,
	clearUserProjectsCache,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

const SECTION = 'zzsrs1';
const TEXT = 'zzsrs2';
const FILTER = 'zzsrs3';
/** A button the persona holds nothing on. */
const BUTTON_DELETE = 'zzsrs5';
const BUTTON_NEW = 'zzsrs4';
const IN_SCOPE_ID = 1;
const OUT_OF_SCOPE_ID = 2;
/** Never created: the no-oracle leg. */
const MISSING_ID = 987654;
const IN_PROJECT_ID = 958821;
const OUT_PROJECT_ID = 958822;
const USER_ID = 958801;
const PROFILE_ID = 958811;
/** TEST-NET-3: the activity rows this file's doors write are swept by it. */
const CLIENT_IP = '203.0.113.89';

const scopedRecord = (sectionId: number, projectId: number) => ({
	section_tipo: SECTION,
	section_id: sectionId,
	columns: {
		string: { [TEXT]: [{ id: 1, lang: 'lg-nolan', value: `ZZSRS_VALUE_${sectionId}` }] },
		relation: {
			[FILTER]: [
				{
					id: 1,
					type: 'dd151',
					section_tipo: 'dd153',
					section_id: projectId,
					from_component_tipo: FILTER,
				},
			],
		},
	},
});

const SITUATION = situation({
	name: 'start deep-link record scope',
	tld: 'zzsrs',
	nodes: [
		{ tipo: SECTION, parent: 'test1', model: 'section', term: { 'lg-eng': 'zzsrs scoped' } },
		{ tipo: TEXT, parent: SECTION, model: 'component_input_text', order_number: 1 },
		// The section's button_new (at 2 in the persona's profile). The persona
		// CREATES here through core create, which is SECTION level (T0-2 D4
		// REVISED, authorizeSectionCreate) and does not ask it; the button keeps
		// the section create-able at the New-button doors too.
		{ tipo: BUTTON_NEW, parent: SECTION, model: 'button_new', order_number: 3 },
		{ tipo: BUTTON_DELETE, parent: SECTION, model: 'button_delete', order_number: 4 },
		{
			tipo: FILTER,
			parent: SECTION,
			model: 'component_filter',
			order_number: 2,
			term: { 'lg-eng': 'Projects' },
			relations: [{ tipo: 'dd153' }],
		},
	],
	records: [
		scopedRecord(IN_SCOPE_ID, IN_PROJECT_ID),
		scopedRecord(OUT_OF_SCOPE_ID, OUT_PROJECT_ID),
	],
});

const locator = (from: string, sectionTipo: string, sectionId: number) => ({
	id: 1,
	type: 'dd151',
	section_id: sectionId,
	section_tipo: sectionTipo,
	from_component_tipo: from,
});

async function insertRow(table: string, sectionTipo: string, sectionId: number, columns: object) {
	const entries = Object.entries(columns);
	const names = entries.map(([name]) => `"${name}"`).join(', ');
	const values = entries.map((_, index) => `$${index + 3}::text::jsonb`).join(', ');
	await sql.unsafe(
		`INSERT INTO "${table}" (section_tipo, section_id, ${names}) VALUES ($1, $2, ${values})`,
		[sectionTipo, sectionId, ...entries.map(([, value]) => encodeForJsonb(value))],
	);
}

function clearSecurityCaches() {
	clearPrincipalCache();
	clearUserProjectsCache();
	clearPermissionsCache();
}

async function sweep() {
	await assertTestDatabase('start_record_scope_native sweep');
	await deleteMatrixRecord('matrix_users', 'dd128', USER_ID);
	await deleteMatrixRecord('matrix_profiles', 'dd234', PROFILE_ID);
	await sql.unsafe("DELETE FROM matrix_activity WHERE string->'dd544'->0->>'value' = $1", [
		CLIENT_IP,
	]);
	clearSecurityCaches();
}

async function contextFor(userId: number, isGlobalAdmin: boolean) {
	const session = getSession(createSession(userId, `zzsrs_${userId}`, isGlobalAdmin));
	return {
		requestId: 'start_record_scope',
		clientIp: CLIENT_IP,
		session,
		csrfCandidate: session?.csrfToken ?? null,
		principal: await resolvePrincipal(userId),
	};
}

const startRqo = (searchObj: Record<string, string>) => ({
	action: 'start',
	dd_api: 'dd_core_api',
	options: { search_obj: searchObj, menu: false },
});

async function start(userId: number, searchObj: Record<string, string>) {
	return dispatchRqo(
		startRqo(searchObj) as never,
		(await contextFor(userId, userId === -1)) as never,
	);
}

const codeOf = (body: Record<string, unknown>) =>
	(body.error as { code?: string } | undefined)?.code;

function sectionContextOf(body: Record<string, unknown>): Record<string, unknown> | undefined {
	return ((body.data as { context?: Record<string, unknown>[] } | undefined)?.context ?? []).find(
		(entry) => entry.tipo === SECTION,
	);
}

/**
 * The record a section deep link's context names: `section_id_selected` when
 * start reopened it inside a navigation, `section_id` when it pinned it alone
 * (WC-2026-11-09-start-deep-link-found-set-position).
 */
function namedRecordOf(body: Record<string, unknown>): unknown {
	const entry = sectionContextOf(body);
	return entry?.section_id_selected ?? entry?.section_id;
}

describe.if(DB_READY)('start: a section deep link is record-scope gated', () => {
	beforeAll(async () => {
		await assertTestDatabase('start_record_scope_native');
		await sweep();
		await ensureSituation(SITUATION);
		await insertRow('matrix_profiles', 'dd234', PROFILE_ID, {
			string: { dd237: [{ id: 1, lang: 'lg-eng', value: 'zzsrs profile' }] },
			misc: {
				dd774: [
					{ id: 1, tipo: SECTION, section_tipo: SECTION, value: 2 },
					{ id: 2, tipo: TEXT, section_tipo: SECTION, value: 2 },
					{ id: 3, tipo: BUTTON_NEW, section_tipo: SECTION, value: 2 },
				],
			},
		});
		await insertRow('matrix_users', 'dd128', USER_ID, {
			string: { dd132: [{ id: 1, lang: 'lg-nolan', value: `zzsrs_${USER_ID}` }] },
			relation: {
				dd131: [locator('dd131', 'dd64', 1)],
				dd244: [locator('dd244', 'dd64', 2)],
				dd515: [locator('dd515', 'dd64', 2)],
				dd1725: [locator('dd1725', 'dd234', PROFILE_ID)],
				dd170: [locator('dd170', 'dd153', IN_PROJECT_ID)],
			},
		});
		clearSecurityCaches();
	});

	afterAll(async () => {
		await sweep();
		expect(await dropSituation(SITUATION)).toBe(0);
	});

	test('the persona is a non-admin holding the section', async () => {
		const principal = await resolvePrincipal(USER_ID);
		expect(principal).toMatchObject({ isGlobalAdmin: false });
	});

	test('an out-of-project record → 403 perm.denied + environment, nothing about the record', async () => {
		const refused = await start(USER_ID, { tipo: SECTION, id: String(OUT_OF_SCOPE_ID) });
		expect({ status: refused.status, code: codeOf(refused.body) }).toEqual({
			status: 403,
			code: 'perm.denied',
		});
		const environment = (
			refused.body as { environment?: { result?: { page_globals?: { labels_version?: string } } } }
		).environment;
		expect(environment?.result?.page_globals?.labels_version).toBeDefined();
		expect('data' in refused.body).toBe(false);
		const text = JSON.stringify(refused.body);
		expect(text).not.toContain(SECTION);
		expect(refused.body.error as object).not.toHaveProperty('coordinates');
	});

	test('a missing id answers the same status, code, message and shape (no existence oracle)', async () => {
		const shape = async (id: number) => {
			const answer = await start(USER_ID, { tipo: SECTION, id: String(id) });
			const error = answer.body.error as Record<string, unknown>;
			return {
				status: answer.status,
				keys: Object.keys(answer.body)
					.filter((key) => key !== 'request_id')
					.sort(),
				error: { ...error, request_id: undefined },
			};
		};
		const outOfScope = await shape(OUT_OF_SCOPE_ID);
		expect(outOfScope.status).toBe(403);
		expect(await shape(MISSING_ID)).toEqual(outOfScope);
	});

	test('an in-scope record → 200 with the record named', async () => {
		const allowed = await start(USER_ID, { tipo: SECTION, id: String(IN_SCOPE_ID) });
		expect(allowed.status).toBe(200);
		expect(namedRecordOf(allowed.body)).toBe(IN_SCOPE_ID);
		// The scoped principal's navigation: the record reopens inside the
		// sections it may list (its projects), at a truthful position — not
		// pinned alone (WC-2026-11-09-start-deep-link-found-set-position).
		const entry = sectionContextOf(allowed.body);
		expect(entry?.section_id_selected).toBe(IN_SCOPE_ID);
		const sqo = (
			entry?.request_config as { type?: string; sqo?: { offset?: unknown } }[] | undefined
		)?.find((item) => item.type === 'main')?.sqo;
		// id 1 is the lowest id of the section: first in its default order
		expect(sqo?.offset).toBe(0);
	});

	test('the opened section carries the buttons of ITS reader, not every button (RDA-669)', async () => {
		const buttons = async (userId: number) => {
			const { body } = await start(userId, { tipo: SECTION, id: String(IN_SCOPE_ID) });
			const entry = sectionContextOf(body) as { buttons?: { tipo: string }[] } | undefined;
			return (entry?.buttons ?? []).map((button) => button.tipo);
		};
		expect(await buttons(-1)).toEqual([BUTTON_NEW, BUTTON_DELETE]);
		expect(await buttons(USER_ID)).toEqual([BUTTON_NEW]);
	});

	test('a record the persona just created → 200', async () => {
		const context = await contextFor(USER_ID, false);
		const created = await dispatchRqo(
			{
				action: 'create',
				dd_api: 'dd_core_api',
				source: { section_tipo: SECTION, tipo: SECTION, model: 'section' },
			} as never,
			context as never,
		);
		expect({ status: created.status, code: codeOf(created.body) ?? null }).toEqual({
			status: 200,
			code: null,
		});
		const newId = Number(created.body.data);
		expect(newId).toBeGreaterThan(OUT_OF_SCOPE_ID);
		const allowed = await start(USER_ID, { tipo: SECTION, id: String(newId) });
		expect(allowed.status).toBe(200);
	});

	test('the superuser opens the out-of-project record (it exists: the refusal is scope)', async () => {
		const allowed = await start(-1, { tipo: SECTION, id: String(OUT_OF_SCOPE_ID) });
		expect(allowed.status).toBe(200);
		expect(namedRecordOf(allowed.body)).toBe(OUT_OF_SCOPE_ID);
	});

	test('the component data read behind such a link never carries the out-of-project value', async () => {
		const read = async (userId: number, sectionId: number) =>
			dispatchRqo(
				{
					action: 'read',
					dd_api: 'dd_core_api',
					source: {
						action: 'get_data',
						model: 'component_input_text',
						tipo: TEXT,
						section_tipo: SECTION,
						section_id: sectionId,
						mode: 'edit',
						lang: 'lg-nolan',
					},
				} as never,
				(await contextFor(userId, userId === -1)) as never,
			);
		const value = (sectionId: number) => `ZZSRS_VALUE_${sectionId}`;
		const editor = JSON.stringify((await read(USER_ID, OUT_OF_SCOPE_ID)).body);
		const own = JSON.stringify((await read(USER_ID, IN_SCOPE_ID)).body);
		const superuser = JSON.stringify((await read(-1, OUT_OF_SCOPE_ID)).body);
		expect(editor).not.toContain(value(OUT_OF_SCOPE_ID));
		expect(own).toContain(value(IN_SCOPE_ID)); // non-vacuity: the read shape returns values
		expect(superuser).toContain(value(OUT_OF_SCOPE_ID));
	});

	test('NO source.tipo is no bypass: read is refused as invalid, count is scoped and refused on an ungranted section', async () => {
		const ask = async (action: 'read' | 'count', userId: number, sectionTipo: string) =>
			dispatchRqo(
				{
					action,
					dd_api: 'dd_core_api',
					source: { section_tipo: sectionTipo, mode: 'list', model: 'section' },
					sqo: { section_tipo: [sectionTipo], limit: 10, offset: 0 },
				} as never,
				(await contextFor(userId, userId === -1)) as never,
			);
		const read = await ask('read', USER_ID, SECTION);
		expect([read.status, codeOf(read.body)]).toEqual([400, 'request.invalid_source']);
		expect(JSON.stringify(read.body)).not.toContain('ZZSRS_VALUE_');
		const count = await ask('count', USER_ID, SECTION);
		expect(count.status).toBe(200);
		expect((count.body.data as { total: number }).total).toBe(
			((await ask('count', -1, SECTION)).body.data as { total: number }).total - 1,
		);
		// a section the persona holds no grant on: refused without naming a component
		const ungranted = await ask('count', USER_ID, 'dd88');
		expect([ungranted.status, codeOf(ungranted.body)]).toEqual([403, 'perm.denied']);
	});

	test('get_indexation_grid: an out-of-project or missing term record → the same 403, in-scope → 200', async () => {
		const grid = async (userId: number, sectionId: number) => {
			const answer = await dispatchRqo(
				{
					action: 'get_indexation_grid',
					dd_api: 'dd_core_api',
					source: { section_tipo: SECTION, section_id: sectionId, tipo: TEXT, value: [SECTION] },
					sqo: { mode: 'related', section_tipo: [SECTION], limit: 10, offset: 0 },
				} as never,
				(await contextFor(userId, userId === -1)) as never,
			);
			const error = answer.body.error as { code?: string; message?: string } | undefined;
			// status, code and public message: the debug coordinates echo the caller's own id
			return { status: answer.status, code: error?.code ?? null, message: error?.message ?? null };
		};
		const outOfScope = await grid(USER_ID, OUT_OF_SCOPE_ID);
		expect([outOfScope.status, outOfScope.code]).toEqual([403, 'perm.denied']);
		expect(await grid(USER_ID, MISSING_ID)).toEqual(outOfScope);
		expect((await grid(USER_ID, IN_SCOPE_ID)).status).toBe(200);
		expect((await grid(-1, OUT_OF_SCOPE_ID)).status).toBe(200); // it exists: the refusal is scope
	});

	// RCY-022: the related host gate judged filter_by_locators ONE ENTRY AT A TIME — an
	// assembler + a statement per wire entry. Batched now: deduped, one scope statement
	// per section chunk; the verdict is unchanged (one out-of-scope host refuses all).
	test('related host gates over 1,500 host locators: one batched judgement, same verdict', async () => {
		const related = async (hosts: number[], route: 'count' | 'related_search') => {
			// every scope probe is one assembler run (record_scope visibleSectionIds)
			const statements = spyOn(assembler, 'buildSearchSql');
			try {
				const answer = await dispatchRqo(
					{
						action: route === 'count' ? 'count' : 'read',
						dd_api: 'dd_core_api',
						source:
							route === 'count'
								? { section_tipo: SECTION, mode: 'list', model: 'section' }
								: { section_tipo: SECTION, tipo: SECTION, action: 'related_search' },
						sqo: {
							mode: 'related',
							section_tipo: ['all'],
							filter_by_locators: hosts.map((id) => ({ section_tipo: SECTION, section_id: id })),
						},
					} as never,
					(await contextFor(USER_ID, false)) as never,
				);
				return {
					status: answer.status,
					code: codeOf(answer.body),
					statements: statements.mock.calls.length,
				};
			} finally {
				statements.mockRestore();
			}
		};
		// 300 DISTINCT in-scope hosts (the request memo already collapses repeats, so
		// distinct ids are what cost one probe each), each named five times
		const extra = Array.from({ length: 300 }, (_, i) => 960000 + i);
		const { getMatrixTableFromTipo } = await import('../../src/core/ontology/resolver.ts');
		const table = (await getMatrixTableFromTipo(SECTION)) ?? 'matrix';
		for (const id of extra)
			await insertRow(table, SECTION, id, scopedRecord(id, IN_PROJECT_ID).columns);
		try {
			const hosts = Array.from({ length: 5 }, () => [IN_SCOPE_ID, ...extra]).flat();
			// both related-host doors: count's sqo gate (dd_core_api) and the
			// related_search route (read_facade)
			for (const route of ['count', 'related_search'] as const) {
				const inScope = await related(hosts, route);
				expect([route, inScope.status]).toEqual([route, 200]);
				expect([route, inScope.statements < 60]).toEqual([route, true]);
				const mixed = await related([...hosts, OUT_OF_SCOPE_ID], route);
				expect([route, mixed.status, mixed.code]).toEqual([route, 403, 'perm.denied']);
				expect([route, mixed.statements < 60]).toEqual([route, true]);
			}
		} finally {
			await sql.unsafe(
				`DELETE FROM "${table}" WHERE section_tipo = $1 AND section_id = ANY($2::int[])`,
				[SECTION, extra],
			);
		}
	}, 60_000);

	// C1 hand-off on RCY-022: the two related-host doors read the host id by TWO rules —
	// count/read's sqo gate by Number() ('' → record 0, 'Q42' → NaN), the related_search
	// route by hostRecordId (blank / non-integer = no record of ours: the section grant
	// answers). One host list, one verdict, whichever door asks.
	test('both related-host doors read a host id by ONE rule (hostRecordId)', async () => {
		const verdict = async (sectionId: unknown, route: 'count' | 'related_search') => {
			const answer = await dispatchRqo(
				{
					action: route === 'count' ? 'count' : 'read',
					dd_api: 'dd_core_api',
					source:
						route === 'count'
							? { section_tipo: SECTION, mode: 'list', model: 'section' }
							: { section_tipo: SECTION, tipo: SECTION, action: 'related_search' },
					sqo: {
						mode: 'related',
						section_tipo: ['all'],
						filter_by_locators: [{ section_tipo: SECTION, section_id: sectionId }],
					},
				} as never,
				(await contextFor(USER_ID, false)) as never,
			);
			return [answer.status, codeOf(answer.body)];
		};
		const spellings: unknown[] = [
			'',
			'Q42',
			`0${IN_SCOPE_ID}`,
			String(OUT_OF_SCOPE_ID),
			OUT_OF_SCOPE_ID,
			-1,
		];
		const answers: unknown[] = [];
		for (const spelling of spellings) {
			const count = await verdict(spelling, 'count');
			const search = await verdict(spelling, 'related_search');
			expect([spelling, count]).toEqual([spelling, search]);
			answers.push(count[0]);
		}
		// non-vacuous: the list holds both an admitted and a refused host
		expect(answers).toEqual([200, 200, 200, 403, 403, 403]);
	});

	test('a NON-POSITIVE host is a record address on both doors — even for a global admin (C1 hand-off, 4d1e506480 class)', async () => {
		// the admin bypass must sit AFTER the non-positive refusal: root's own dd128/-1
		// is a record, and "who points at it" is not answered by the section grant
		const verdict = async (
			sectionTipo: string,
			sectionId: unknown,
			route: 'count' | 'related_search',
		) => {
			const answer = await dispatchRqo(
				{
					action: route === 'count' ? 'count' : 'read',
					dd_api: 'dd_core_api',
					source:
						route === 'count'
							? { section_tipo: sectionTipo, mode: 'list', model: 'section' }
							: { section_tipo: sectionTipo, tipo: sectionTipo, action: 'related_search' },
					sqo: {
						mode: 'related',
						section_tipo: ['all'],
						filter_by_locators: [{ section_tipo: sectionTipo, section_id: sectionId }],
					},
				} as never,
				(await contextFor(-1, true)) as never,
			);
			return answer.status;
		};
		for (const sectionTipo of ['dd128', SECTION]) {
			for (const id of [-1, '-1', 0, '0']) {
				for (const route of ['count', 'related_search'] as const) {
					expect([sectionTipo, id, route, await verdict(sectionTipo, id, route)]).toEqual([
						sectionTipo,
						id,
						route,
						403,
					]);
				}
			}
		}
		// controls: a blank id names no record (the section grant answers); a positive id is answered
		for (const route of ['count', 'related_search'] as const) {
			expect(await verdict(SECTION, '', route)).toBe(200);
			expect(await verdict(SECTION, IN_SCOPE_ID, route)).toBe(200);
		}
	});

	test('untouched by the check: id 0', async () => {
		const zero = await start(USER_ID, { tipo: SECTION, id: '0' });
		expect(zero.status).toBe(200);
	});

	test('a COMPONENT deep link is gated alike: out-of-project and missing → the same 403, in-scope → 200', async () => {
		const component = async (id: number) => {
			const answer = await start(USER_ID, { tipo: TEXT, section_tipo: SECTION, id: String(id) });
			const error = answer.body.error as Record<string, unknown> | undefined;
			return {
				status: answer.status,
				error: error ? ({ ...error, request_id: undefined } as Record<string, unknown>) : null,
			};
		};
		const outOfScope = await component(OUT_OF_SCOPE_ID);
		expect([outOfScope.status, outOfScope.error?.code]).toEqual([403, 'perm.denied']);
		expect(await component(MISSING_ID)).toEqual(outOfScope);
		expect((await component(IN_SCOPE_ID)).status).toBe(200);
		// non-vacuity: the record exists and the superuser opens the same link
		const superuser = await start(-1, {
			tipo: TEXT,
			section_tipo: SECTION,
			id: String(OUT_OF_SCOPE_ID),
		});
		expect(superuser.status).toBe(200);
	});

	test('no tipo in the URL: the SUPERUSER lands on Maintenance (dd88) — before any dd1603 read (T2-P03-a)', async () => {
		const answer = await start(-1, {});
		expect(answer.status).toBe(200);
		const pages = (answer.body.data as { context?: Record<string, unknown>[] }).context ?? [];
		expect(pages.map((entry) => [entry.tipo, entry.model])).toEqual([['dd88', 'area_maintenance']]);
	});

	test('no tipo in the URL: the user lands on their dd1603 default section — only one they may read', async () => {
		const landing = async (value: string) => {
			await sql.unsafe(
				`UPDATE matrix_users SET string = jsonb_set(string, '{dd1603}', $1::text::jsonb)
				 WHERE section_tipo = 'dd128' AND section_id = $2`,
				[encodeForJsonb([{ id: 1, lang: 'lg-nolan', value }]), USER_ID],
			);
			const answer = await start(USER_ID, {});
			expect(answer.status).toBe(200);
			return sectionContextOf(answer.body) !== undefined;
		};
		expect(await landing(SECTION)).toBe(true);
		// ungranted (the profile holds only the scratch section), and not a tipo at all
		expect(await landing('dd128')).toBe(false);
		expect(await landing(`${SECTION}; drop`)).toBe(false);
		// back to a good value: the fall-backs above were the value, not a stuck state
		expect(await landing(SECTION)).toBe(true);
	});
});

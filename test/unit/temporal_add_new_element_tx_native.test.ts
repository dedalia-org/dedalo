/**
 * RCZ-103 — the TEMPORAL add_new_element committed its new target record and
 * THEN threw, leaving committed, unlinked records under a 500:
 *  - AUTOREFERENCE: a self-targeting portal on an EMPTY section — the temporal
 *    host's sentinel id (1) equals the fresh record's id, so the link law
 *    refused {X,1} as a self-link after createSectionRecord had committed X/1;
 *  - BATCH: a later change of the same save refused after an earlier
 *    add_new_element had created (the door ran outside any transaction).
 * Now: the temporal host is never an autoreference address (RelationInsertContext
 * hostIsTemporal — the sentinel names no record), and the door's creates run in
 * ONE transaction (a refusal rolls them all back).
 *
 * Legs:
 *  1. self-targeting portal, empty section: '+' → 200, X/1 created AND linked.
 *  2. a PICK of X/1 on the temporal self-targeting portal is kept (it was
 *     silently dropped as an autoreference).
 *  3. batch [add_new_element X, add_new_element ''] → 400, and X holds no new
 *     record (the first create rolled back), no NEW activity row left.
 *  4. (P2-10, WC-079 addendum 2026-12-20) a SCOPED save (temporal_scope: the
 *     scratch is persisted in the same transaction) whose scratch write fails →
 *     refused, the create rolled back, no scratch row.
 *
 * Mutants (each red, then reverted): malformedOrSelfLink ignoring hostIsTemporal
 * → 1 (500) and 2 red; the withTransaction wrapper removed → 3 red (a record left).
 *
 * SITUATION: `zztna` scratch ontology — a section with a button_new and a portal
 * targeting the section itself; every record, counter, TM and activity row swept.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import * as temporalStore from '../../src/core/section/record/temporal_store.ts';
import { clearTemporalScratch } from '../../src/core/section/record/temporal_store.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import {
	countScratchSectionActivityRows,
	sweepScratchSectionActivityRows,
} from '../helpers/activity_rows.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

const SECTION = 'zztna1';
const PORTAL = 'zztna2';
const SENTINEL_ID = 1;
const SCRATCH_SCOPE = 'tool_add_new_element_tx_test'; // leg 4's staging scope, swept

const S = situation({
	tld: 'zztna',
	name: 'temporal add_new_element in one transaction',
	nodes: [
		{ tipo: SECTION, model: 'section', parent: 'dd14' },
		{ tipo: 'zztna3', model: 'button_new', parent: SECTION },
		{
			tipo: PORTAL,
			model: 'component_portal',
			parent: SECTION,
			properties: {
				source: {
					request_config: [{ sqo: { section_tipo: [{ value: [SECTION], source: 'section' }] } }],
				},
			},
		},
	],
});

let context: Record<string, unknown>;
let table = '';

async function temporalSave(
	changedData: unknown[],
	entries: unknown[] = [],
	sourceExtra: Record<string, unknown> = {},
) {
	return dispatchRqo(
		{
			action: 'save',
			dd_api: 'dd_core_api',
			prevent_lock: true,
			source: {
				model: 'component_portal',
				tipo: PORTAL,
				section_tipo: SECTION,
				section_id: SENTINEL_ID,
				mode: 'edit',
				lang: 'lg-nolan',
				is_temporal: true,
				...sourceExtra,
			},
			data: { entries, changed_data: changedData },
		} as unknown as Rqo,
		context as never,
	);
}

async function sectionIds(): Promise<number[]> {
	const rows = (await sql.unsafe(
		`SELECT section_id FROM "${table}" WHERE section_tipo = $1 ORDER BY section_id`,
		[SECTION],
	)) as { section_id: number }[];
	return rows.map((row) => Number(row.section_id));
}

function linkedIds(response: { body: unknown }): number[] {
	const body = response.body as { data: { data: Record<string, unknown>[] } };
	const item = body.data.data.find((entry) => entry.tipo === PORTAL);
	return ((item?.entries ?? []) as Record<string, unknown>[]).map((entry) =>
		Number(entry.section_id),
	);
}

beforeAll(async () => {
	// a killed earlier run leaves zztna1/1 and its counter behind: sweep first, so the
	// section starts empty and the fresh id IS the sentinel 1 (review-diff 2026-12-17)
	await sweepScratchSectionActivityRows(SECTION);
	await dropSituation(S);
	await ensureSituation(S);
	table = (await getMatrixTableFromTipo(SECTION)) ?? '';
	expect(table, 'FLOOR: the scratch section resolves a table').not.toBe('');
	const token = createSession(-1, 'root', true);
	const session = getSession(token);
	context = {
		requestId: 'temporal_add_new_element_tx_native',
		clientIp: '127.0.0.1',
		session,
		csrfCandidate: session?.csrfToken ?? null,
		principal: await resolvePrincipal(-1),
	};
}, 60_000);

afterAll(async () => {
	await clearTemporalScratch(-1, SCRATCH_SCOPE);
	await sweepScratchSectionActivityRows(SECTION);
	expect(await dropSituation(S)).toBe(0);
	expect(await countScratchSectionActivityRows(SECTION)).toBe(0);
});

describe('RCZ-103: the temporal add_new_element never leaves a committed, unlinked record', () => {
	test('1. self-targeting portal on an EMPTY section: X/1 is created AND linked', async () => {
		// the section starts empty (beforeAll swept it): the fresh id below must be the sentinel
		expect((await sectionIds()).length, 'the section starts empty').toBe(0);
		const response = await temporalSave([{ action: 'add_new_element', value: SECTION }]);
		expect(response.status).toBe(200);
		const ids = await sectionIds();
		expect(ids.length).toBe(1); // FLOOR: exactly one record was created
		expect(ids).toEqual([SENTINEL_ID]); // the fresh id IS the sentinel
		expect(linkedIds(response)).toEqual([SENTINEL_ID]);
	});

	test('2. a pick of X/1 on the temporal self-targeting portal is a link, not a self-link', async () => {
		const pick = {
			type: 'dd151',
			section_tipo: SECTION,
			section_id: SENTINEL_ID,
			from_component_tipo: PORTAL,
		};
		const response = await temporalSave([{ action: 'insert', key: 0, value: pick }]);
		expect(response.status).toBe(200);
		expect(linkedIds(response)).toEqual([SENTINEL_ID]);
	});

	test('3. a batch refused after its first create rolls the create back', async () => {
		const before = await sectionIds();
		const activityBefore = await countScratchSectionActivityRows(SECTION);
		const response = await temporalSave([
			{ action: 'add_new_element', value: SECTION },
			{ action: 'add_new_element', value: '' },
		]);
		expect(response.status).toBe(400);
		expect(await sectionIds()).toEqual(before);
		expect(await countScratchSectionActivityRows(SECTION)).toBe(activityBefore);
	});

	test('4. a scoped save whose scratch WRITE fails rolls its add_new_element create back (P2-10)', async () => {
		await clearTemporalScratch(-1, SCRATCH_SCOPE);
		const before = await sectionIds();
		const activityBefore = await countScratchSectionActivityRows(SECTION);
		// the REAL write runs, THEN the failure: the zero-row check below proves the
		// scratch row rolled back with the create, not that nothing was ever written
		const realWrite = temporalStore.writeTemporalScratch;
		const spy = spyOn(temporalStore, 'writeTemporalScratch').mockImplementation(
			async (...args: Parameters<typeof realWrite>) => {
				await realWrite(...args);
				throw new Error('zz injected scratch write failure');
			},
		);
		let response: { status: number; body: unknown };
		let writes = 0;
		try {
			response = await temporalSave([{ action: 'add_new_element', value: SECTION }], [], {
				temporal_scope: SCRATCH_SCOPE,
			});
		} finally {
			writes = spy.mock.calls.length;
			spy.mockRestore();
		}
		expect(writes, 'FLOOR: the scoped save reached the scratch write').toBe(1);
		expect(response.status).toBeGreaterThanOrEqual(400);
		expect(await sectionIds()).toEqual(before);
		expect(await countScratchSectionActivityRows(SECTION)).toBe(activityBefore);
		const rows = (await sql.unsafe(
			'SELECT count(*)::int AS n FROM dedalo_ts_temporal_scratch WHERE user_id = $1 AND scope = $2',
			[-1, SCRATCH_SCOPE],
		)) as { n: number }[];
		expect(rows[0]?.n, 'the scratch row outlived the rolled-back save').toBe(0);
	});
});

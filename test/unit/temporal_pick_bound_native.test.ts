/**
 * RCZ-073 residual — the temporal relation pick is JUDGED against the echo's
 * bound BEFORE anything is written.
 *
 * The echo (resolveRelationEcho → resolveSearchData) refuses a picked set over
 * CLIENT_MAX_LOCATOR_PINS. Before this gate the door persisted the pick to the
 * scratch row (and ran every add_new_element create) FIRST, then the echo
 * refused: an oversized pick was stored, then refused — the next read restored
 * a value the operator was told had failed.
 *
 * Driven through `dispatchRqo` against the real scratch table, on test3/test80:
 *   - one past the cap (entries + an insert) → request.invalid_source, NO
 *     scratch row;
 *   - the cap counts add_new_element links: entries at the cap + one create →
 *     refused, NO record created in the target section, NO scratch row;
 *   - exactly at the cap → accepted and stored (the bound is `>`, not `>=`).
 *
 * Mutant (the bound check removed from resolveTemporalSave): the first two legs
 * go red — the scratch holds the oversized pick, and the add_new_element record
 * is committed.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { CLIENT_MAX_LOCATOR_PINS } from '../../src/core/concepts/sqo.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { clearTemporalScratch } from '../../src/core/section/record/temporal_store.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';

const SECTION = 'test3';
const PORTAL = 'test80';
const SCOPE = 'tool_pick_bound_test';

let tsContext: Record<string, unknown>;

beforeAll(async () => {
	const token = createSession(-1, 'root', true);
	const session = getSession(token);
	tsContext = {
		requestId: 'temporal_pick_bound',
		clientIp: '127.0.0.1',
		session,
		csrfCandidate: session?.csrfToken ?? null,
		principal: await resolvePrincipal(-1),
	};
	await clearTemporalScratch(-1, SCOPE);
});

afterAll(async () => {
	await clearTemporalScratch(-1, SCOPE);
});

const portal = {
	model: 'component_portal',
	tipo: PORTAL,
	section_tipo: SECTION,
	section_id: 1,
	mode: 'edit',
	lang: 'lg-eng',
	is_temporal: true,
	temporal_scope: SCOPE,
};

/** `count` target locators; never id 1 (the temporal host sentinel IS test3/1). */
const locators = (count: number, from = 2) =>
	Array.from({ length: count }, (_, index) => ({
		type: 'dd151',
		section_tipo: SECTION,
		section_id: String(from + index),
	}));

const save = (entries: unknown[], changedData: unknown[]) =>
	dispatchRqo(
		{
			action: 'save',
			dd_api: 'dd_core_api',
			source: portal,
			data: { changed_data: changedData, entries },
		} as unknown as Rqo,
		tsContext as never,
	);

const errorCode = (response: { body: unknown }) =>
	(response.body as { error?: { code?: string } }).error?.code;

const scratchRows = async (): Promise<number> =>
	Number(
		(
			(await sql.unsafe(
				`SELECT count(*)::int AS n FROM dedalo_ts_temporal_scratch
				  WHERE user_id = $1 AND scope = $2 AND component_tipo = $3`,
				[-1, SCOPE, PORTAL],
			)) as { n: number }[]
		)[0]?.n ?? 0,
	);

const maxSectionId = async (): Promise<number> =>
	Number(
		(
			(await sql.unsafe(
				`SELECT coalesce(max(section_id), 0) AS n FROM matrix_test WHERE section_tipo = $1`,
				[SECTION],
			)) as { n: number }[]
		)[0]?.n ?? 0,
	);

describe('RCZ-073 — the temporal pick is bounded before it is persisted', () => {
	test('one past the cap is refused and NOTHING is stored', async () => {
		await clearTemporalScratch(-1, SCOPE);
		const refused = await save(locators(CLIENT_MAX_LOCATOR_PINS), [
			{ action: 'insert', id: null, value: locators(1, CLIENT_MAX_LOCATOR_PINS + 2)[0] },
		]);
		expect(refused.status).toBe(400);
		expect(errorCode(refused)).toBe('request.invalid_source');
		expect(await scratchRows()).toBe(0);
	});

	test('an add_new_element link counts: refused with NO record created and nothing stored', async () => {
		await clearTemporalScratch(-1, SCOPE);
		const before = await maxSectionId();
		const refused = await save(locators(CLIENT_MAX_LOCATOR_PINS), [
			{ action: 'add_new_element', id: null, value: SECTION },
		]);
		expect(refused.status).toBe(400);
		expect(errorCode(refused)).toBe('request.invalid_source');
		expect(await maxSectionId()).toBe(before);
		expect(await scratchRows()).toBe(0);
	});

	test('exactly at the cap is accepted and stored', async () => {
		await clearTemporalScratch(-1, SCOPE);
		const saved = await save(locators(CLIENT_MAX_LOCATOR_PINS - 1), [
			{ action: 'insert', id: null, value: locators(1, CLIENT_MAX_LOCATOR_PINS + 1)[0] },
		]);
		expect(saved.status).toBe(200);
		expect(await scratchRows()).toBe(1);
	});
});

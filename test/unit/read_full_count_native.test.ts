/**
 * A READ ANSWERS RECORDS, WHATEVER `full_count` SAYS (RDA-1433) —
 * WC-2026-12-24-read-ignores-full-count.
 *
 * `full_count` turns a search into its count statement (one row, no record in
 * it). The client schema accepts the key, so a `read` that carried it answered a
 * page whose one entry named no record. The total is the `count` action's
 * alone. Driven through the wire door, on the standing test3 records.
 */

import { describe, expect, test } from 'bun:test';
import { type ApiRequestContext, dispatchRqo } from '../../src/core/api/dispatch.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';

const SECTION = 'test3';

function rootContext(): ApiRequestContext {
	const session = getSession(createSession(-1, 'root', true));
	return {
		requestId: 'read-full-count-native',
		clientIp: '127.0.0.1',
		session,
		csrfCandidate: session?.csrfToken ?? null,
		principal: { userId: -1, isGlobalAdmin: true, isDeveloper: true },
	};
}

/** The record ids a list read of test3 answers, five at most, with `extra` keys in its SQO. */
async function readIds(extra: Record<string, unknown>): Promise<unknown[]> {
	const outcome = await dispatchRqo(
		{
			action: 'read',
			dd_api: 'dd_core_api',
			source: {
				action: 'search',
				model: 'section',
				tipo: SECTION,
				section_tipo: SECTION,
				mode: 'list',
				lang: 'lg-spa',
				session_save: false,
			},
			sqo: { section_tipo: [SECTION], limit: 5, offset: 0, ...extra },
		} as unknown as Rqo,
		rootContext(),
	);
	expect(outcome.status).toBe(200);
	const { data } = outcome.body.data as {
		data: { typo?: string; entries?: { section_id: unknown }[] }[];
	};
	const entries = data.find((item) => item.typo === 'sections')?.entries ?? [];
	return entries.map((entry) => entry.section_id);
}

describe('read with full_count', () => {
	test('answers the same records with and without the flag', async () => {
		const plain = await readIds({});
		expect(plain.length).toBe(5);
		expect(plain.every((id) => Number.isInteger(id))).toBe(true);
		expect(await readIds({ full_count: true })).toEqual(plain);
		expect(await readIds({ full_count: false })).toEqual(plain);
	});

	test("the total is the count action's, over the same SQO", async () => {
		const outcome = await dispatchRqo(
			{
				action: 'count',
				dd_api: 'dd_core_api',
				source: { model: 'section', tipo: SECTION, section_tipo: SECTION },
				sqo: { section_tipo: [SECTION], limit: 5, offset: 0 },
			} as unknown as Rqo,
			rootContext(),
		);
		expect(outcome.status).toBe(200);
		const { total } = outcome.body.data as { total: number };
		expect(total).toBeGreaterThan(5);
	});
});

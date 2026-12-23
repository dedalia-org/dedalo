/**
 * Raw record data view — the dedicated, hard-locked GET endpoint (admin tool,
 * core/api/raw_view.ts). Verifies the three gates that make it stricter than the
 * PHP read_raw path, all fail-closed:
 *   - unauthenticated            → 404 (no existence leak);
 *   - invalid identifiers        → 404 (before any SQL);
 *   - non-admin authenticated    → 403;
 *   - users section dd128        → 403, even for the superuser (data denylist);
 *   - admin + normal section     → 200, pretty-printed, same engine as read_raw;
 *   - admin with a narrower profile → the notice of the narrowed answer (RDA-161).
 *
 * The identity gates (session/admin/identifier/denylist) run without Postgres —
 * the superuser resolves in-memory and the denylist refuses before any DB read.
 * The two DB-backed cases guard on a live-connection probe so the file is honest
 * on a machine without the shared database.
 */
// Migrated to the generic `test` TLD 2026-08-20: the 200 case no longer hopes an
// install's record is present — the gate OWNS `testmint1` §1 through the test
// corpus and drops it again.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { config } from '../../src/config/config.ts';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import { dropTestCorpus, ensureTestCorpus } from '../../src/core/test_data/test_corpus/ensure.ts';
import { handleRequest } from '../../src/server.ts';
import { clearSecurityCaches, profileIdentities } from '../helpers/profile_identities.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

const context = { requestId: 'raw-view-test', startedAt: 0 };
const RAW_URL = '/dedalo/core/api/v1/raw';

// A record this gate OWNS: the `test`-TLD twin of the harvested corpus.
const SAMPLE_SECTION_TIPO = 'testmint1';
const SAMPLE_SECTION_ID = 1;
const CORPUS_SCOPE = [SAMPLE_SECTION_TIPO];

/** A global admin whose profile grants the section and none of its components. */
const NARROW_ID = 975_341;
const NARROW = profileIdentities('zzrawview', {
	narrow: {
		userId: NARROW_ID,
		project: 975_351,
		grants: [[SAMPLE_SECTION_TIPO, SAMPLE_SECTION_TIPO, 1]],
	},
});

function rawRequest(query: string, sessionToken?: string): Request {
	return new Request(`http://localhost${RAW_URL}?${query}`, {
		headers: sessionToken !== undefined ? { Cookie: `dedalo_ts_session=${sessionToken}` } : {},
	});
}

let dbReady = false;
beforeAll(async () => {
	try {
		await sql`SELECT 1`;
		dbReady = true;
	} catch {
		dbReady = false; // no shared DB on this machine — DB-backed cases skip honestly
	}
	if (dbReady) await ensureTestCorpus(CORPUS_SCOPE);
});

afterAll(async () => {
	if (dbReady) expect(await dropTestCorpus(CORPUS_SCOPE)).toBe(0);
});

describe('raw record data view (dedicated GET, fail-closed)', () => {
	test('no session → 404 (endpoint not revealed)', async () => {
		const response = await handleRequest(
			rawRequest(`section_tipo=${SAMPLE_SECTION_TIPO}&section_id=${SAMPLE_SECTION_ID}`),
			context,
		);
		expect(response.status).toBe(404);
	});

	test('invalid section_tipo → 404 before any SQL', async () => {
		const token = createSession(-1, 'root', true); // superuser: no DB needed to pass the admin gate
		for (const badTipo of ['test167; DROP TABLE matrix', 'TEST167', 'notatipo', '']) {
			const response = await handleRequest(
				rawRequest(`section_tipo=${encodeURIComponent(badTipo)}&section_id=1`, token),
				context,
			);
			expect(response.status).toBe(404);
		}
	});

	test('invalid / missing section_id → 404', async () => {
		const token = createSession(-1, 'root', true);
		for (const badId of ['0', '-3', 'abc', '', '1.5']) {
			const response = await handleRequest(
				rawRequest(
					`section_tipo=${SAMPLE_SECTION_TIPO}&section_id=${encodeURIComponent(badId)}`,
					token,
				),
				context,
			);
			expect(response.status).toBe(404);
		}
	});

	test('users section (dd128) is refused even for the superuser', async () => {
		const token = createSession(-1, 'root', true); // superuser — the block overrides admin
		const response = await handleRequest(
			rawRequest(`section_tipo=${config.usersSectionTipo}&section_id=1`, token),
			context,
		);
		expect(response.status).toBe(403);
		// Envelope v2: converter-made refusal — `perm.denied`, no data, and the
		// message names nothing (the code's disclosure is `operator`).
		const body = (await response.json()) as { ok: unknown; error: { code: string } };
		expect(body.ok).toBe(false);
		expect(body.error.code).toBe('perm.denied');
		expect('data' in body).toBe(false);
	});

	test('authenticated NON-admin → 403', async () => {
		if (!dbReady) return;
		// A user id with no global-admin locator resolves to isGlobalAdmin:false.
		const nonAdminId = 987654321;
		const principal = await resolvePrincipal(nonAdminId);
		expect(principal.isGlobalAdmin).toBe(false); // guard: fixture assumption holds
		const token = createSession(nonAdminId, 'nobody', false);
		const response = await handleRequest(
			rawRequest(`section_tipo=${SAMPLE_SECTION_TIPO}&section_id=${SAMPLE_SECTION_ID}`, token),
			context,
		);
		expect(response.status).toBe(403);
	});

	// RDA-161: what the admin's OWN profile withholds is said, as the POST read_raw says it.
	test('an admin whose profile lacks the components → 200 without them, and the notice', async () => {
		expect(dbReady).toBe(true);
		await NARROW.install();
		try {
			await sql.unsafe(
				`UPDATE matrix_users SET relation = jsonb_set(relation, '{dd244,0,section_id}', '1')
				 WHERE section_tipo = 'dd128' AND section_id = $1`,
				[NARROW_ID],
			);
			clearSecurityCaches();
			expect((await resolvePrincipal(NARROW_ID)).isGlobalAdmin).toBe(true);
			const read = async (token: string) =>
				(await (
					await handleRequest(
						rawRequest(
							`section_tipo=${SAMPLE_SECTION_TIPO}&section_id=${SAMPLE_SECTION_ID}`,
							token,
						),
						context,
					)
				).json()) as { ok: boolean; data: unknown[]; notices?: { code: string }[] };
			const narrowed = await read(createSession(NARROW_ID, 'zzrawview', true));
			expect(narrowed.ok).toBe(true);
			expect(narrowed.notices?.map((notice) => notice.code)).toEqual(['perm.out_of_scope']);
			const whole = await read(createSession(-1, 'root', true));
			expect(whole.notices).toBeUndefined();
			expect(narrowed.data).not.toEqual(whole.data);
		} finally {
			await NARROW.sweep();
			clearSecurityCaches();
		}
	});

	test('admin + normal section → 200 pretty JSON, same result as read_raw', async () => {
		if (!dbReady) return;
		const token = createSession(-1, 'root', true);
		const response = await handleRequest(
			rawRequest(`section_tipo=${SAMPLE_SECTION_TIPO}&section_id=${SAMPLE_SECTION_ID}`, token),
			context,
		);
		expect(response.status).toBe(200);

		const rawText = await response.text();
		// pretty_print: the body is indented (JSON.stringify(…, null, 2)).
		expect(rawText).toContain('\n  ');
		const body = JSON.parse(rawText) as { ok: boolean; data: unknown[]; table: string | null };
		expect(body.ok).toBe(true);
		expect(Array.isArray(body.data)).toBe(true);
		expect(body.data.length).toBe(1);

		// Same engine as the POST read_raw handler: build the equivalent RQO and
		// compare the resolved raw rows (the endpoint just wires the SQO server-side).
		const session = getSession(token);
		const principal = await resolvePrincipal(-1);
		const readRawRqo = {
			action: 'read_raw',
			dd_api: 'dd_core_api',
			options: {
				section_tipo: SAMPLE_SECTION_TIPO,
				tipo: SAMPLE_SECTION_TIPO,
				model: 'section',
				type: 'section',
			},
			sqo: {
				section_tipo: [SAMPLE_SECTION_TIPO],
				filter_by_locators: [
					{ section_tipo: SAMPLE_SECTION_TIPO, section_id: String(SAMPLE_SECTION_ID) },
				],
				limit: 1,
			},
		};
		const dispatched = await dispatchRqo(readRawRqo as unknown as Rqo, {
			requestId: 'raw-view-cmp',
			clientIp: '127.0.0.1',
			session,
			csrfCandidate: session?.csrfToken ?? null,
			principal,
		});
		const dispatchedBody = dispatched.body as unknown as { data: unknown[]; table: string | null };
		expect(body.data).toEqual(dispatchedBody.data);
		// `table` is the owned top-level extension key on BOTH doors.
		expect(body.table).toBe(dispatchedBody.table);
	});
});

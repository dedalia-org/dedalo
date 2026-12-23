/**
 * RCY-416 — request text that jsonb cannot hold (U+0000, a lone surrogate) never
 * reaches a jsonb CONTAINMENT PROBE as a database error.
 *
 * RCX-192 fixed the codec (encodeForJsonb refuses such a string as
 * request.invalid_data) but the probes built their own `JSON.stringify(...)::text::jsonb`
 * bind: an anonymous login or recovery request whose identifier held U+0000 died
 * with an untyped 500 (22P05 / 22P02). THE CLASS: a lookup by an unstorable value
 * matches nothing by definition — no stored row can hold it — so the identity doors
 * answer it as the no-match they already have (login: the ambiguous failure; recovery:
 * the generic answer), and every other request-text probe goes through the codec
 * (`jsonbProbe`) and answers request.invalid_data.
 */
import { describe, expect, test } from 'bun:test';
import { type ApiRequestContext, dispatchRqo } from '../../src/core/api/dispatch.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { sanitizeClientSqo } from '../../src/core/concepts/sqo.ts';
import { readOtherSectionIdsHoldingValue } from '../../src/core/db/matrix.ts';
import { locatorJsonVariants } from '../../src/core/search/containment.ts';
import { buildSearchSql } from '../../src/core/search/sql_assembler.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { openSelectionCursor } from '../../src/diffusion/export/selection_cursor.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { hostReadContext } from '../helpers/host_section_read.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

const UNSTORABLE = ['zz\u0000user', 'zz\uD800user', 'zz\uDC00'] as const;

function anonymous(): ApiRequestContext {
	return {
		requestId: 'jsonb-probe-unstorable',
		clientIp: '198.51.100.216',
		session: null,
		csrfCandidate: null,
	} as ApiRequestContext;
}

async function quietly<T>(run: () => Promise<T>): Promise<T> {
	const [warn, error] = [console.warn, console.error];
	console.warn = () => {};
	console.error = () => {};
	try {
		return await run();
	} finally {
		console.warn = warn;
		console.error = error;
	}
}

function errorCode(body: unknown): string | undefined {
	return (body as { error?: { code?: string } }).error?.code;
}

describe.if(DB_READY)('identity doors: an unstorable identifier is a no-match, not a 500', () => {
	for (const username of UNSTORABLE) {
		test(`login ${JSON.stringify(username)} → the ambiguous login failure`, async () => {
			const outcome = await quietly(() =>
				dispatchRqo(
					{
						dd_api: 'dd_utils_api',
						action: 'login',
						options: { username, auth: 'Wrong-Passw0rd-416' },
					} as Rqo,
					anonymous(),
				),
			);
			expect(errorCode(outcome.body)).toBe('auth.login_failed');
			expect(outcome.status).toBeLessThan(500);
		}, 20_000);

		test(`request_password_reset ${JSON.stringify(username)} → the generic answer`, async () => {
			const outcome = await quietly(() =>
				dispatchRqo(
					{
						dd_api: 'dd_utils_api',
						action: 'request_password_reset',
						options: { identifier: username },
					} as Rqo,
					anonymous(),
				),
			);
			expect(outcome.status).toBe(200);
			// reset_id is a top-level key of the generic answer (render_login.js reads it)
			expect(typeof (outcome.body as { reset_id?: unknown }).reset_id).toBe('string');
		}, 20_000);
	}
});

describe.if(DB_READY)('every other request-text probe answers request.invalid_data', () => {
	for (const value of UNSTORABLE) {
		test(`the uniqueness probe on ${JSON.stringify(value)}`, async () => {
			let code: string | undefined;
			try {
				await readOtherSectionIdsHoldingValue(
					'matrix_users',
					'dd128',
					'string',
					'dd132',
					value,
					null,
				);
			} catch (error) {
				code = (error as { code?: string }).code;
			}
			expect(code).toBe('request.invalid_data');
		});
	}
	for (const value of UNSTORABLE) {
		test(`the search containment probe on a locator holding ${JSON.stringify(value)}`, () => {
			let code: string | undefined;
			try {
				locatorJsonVariants({ section_tipo: 'test3', section_id: '1', from_component_tipo: value });
			} catch (error) {
				code = (error as { code?: string }).code;
			}
			expect(code).toBe('request.invalid_data');
		});
	}
});

/**
 * RCZ-081 — the TEXT-bind sibling: a NUL in request text bound as a plain TEXT
 * parameter (a search `q`) reached Postgres and answered an untyped 500 (22021).
 * The DB door (postgres.ts unstorableTextFailure) types 22021 / 22P05 as
 * request.invalid_data on every lane. Driven through the real API door as root:
 * a list read of test3 filtered on input_text test52 with a NUL in `q`.
 * Mutant (the mapping removed) red: internal.unexpected / 500.
 */
describe.if(DB_READY)("a NUL in a search q is the caller's data, not a 500 (RCZ-081)", () => {
	registerSessionCleanup();
	test('read with q "a\\u0000b" → request.invalid_data', async () => {
		const context = hostReadContext(await resolvePrincipal(-1), 'rcz081-nul-q');
		const outcome = await quietly(() =>
			dispatchRqo(
				{
					action: 'read',
					source: {
						action: 'search',
						model: 'section',
						tipo: 'test3',
						section_tipo: 'test3',
						mode: 'list',
						lang: 'lg-spa',
					},
					sqo: {
						section_tipo: ['test3'],
						limit: 5,
						filter: {
							$and: [
								{
									q: 'a\u0000b',
									path: [
										{
											section_tipo: 'test3',
											component_tipo: 'test52',
											model: 'component_input_text',
										},
									],
								},
							],
						},
					},
				} as unknown as Rqo,
				context as unknown as ApiRequestContext,
			),
		);
		expect(errorCode(outcome.body)).toBe('request.invalid_data');
		expect(outcome.status).toBe(400);
	}, 20_000);

	test('an EXPORT of the same filter is the same 400: its selection runs on a reserved connection (RDA-628)', async () => {
		const built = await buildSearchSql(
			sanitizeClientSqo({
				section_tipo: ['test3'],
				limit: 5,
				filter: {
					$and: [
						{
							q: 'a\u0000b',
							path: [
								{
									section_tipo: 'test3',
									component_tipo: 'test52',
									model: 'component_input_text',
								},
							],
						},
					],
				},
			}),
			{ idsOnly: true },
		);
		const refusal = await openSelectionCursor(built, { pageRows: 1, owner: 9_981 }).then(
			async (cursor) => {
				await cursor.close();
				return null;
			},
			(error: { code?: string; coordinates?: { lane?: string } }) => error,
		);
		expect(refusal?.code).toBe('request.invalid_data');
		expect(refusal?.coordinates?.lane).toBe('reserved');
	}, 20_000);
});

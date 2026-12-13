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
import { readOtherSectionIdsHoldingValue } from '../../src/core/db/matrix.ts';
import { locatorJsonVariants } from '../../src/core/search/containment.ts';
import { DB_READY } from '../helpers/db_ready.ts';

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

/**
 * THE TEXT-AREA TAG ENDPOINT'S LOCATOR BRANCH IS A READ DOOR (RC deep audit
 * RCX-133; read_door: http:GET /dedalo/core/component_text_area/tag).
 *
 * A locator tag (`?id=<JSON locator>`) 302s to the named record's media path,
 * built from ITS image_id / additional_path values. The endpoint asked only for
 * a live session, so any session holder could iterate section_id over another
 * project's section and read those values out of each Location header. Now the
 * record read door runs first (authorizeRecordAccess, READ mode: section floor,
 * the pair, the record scope) and every refusal is the same 404 as a miss.
 *
 * Root (every grant by rule) gets the redirect — the non-vacuity control; the
 * ACL fixture's reader, granted test3 = 1 but NOT the image component test99,
 * gets the 404 with no Location.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { handleTagRequest } from '../../src/core/components/component_text_area/tag_endpoint.ts';
import {
	createSession,
	destroySession,
	SESSION_COOKIE,
} from '../../src/core/security/session_store.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import {
	ACL_NON_ADMIN_USER_ID,
	installAclIdentityFixture,
	removeAclIdentityFixture,
} from '../helpers/acl_identity_fixture.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

/** test3/1's component_image (test99): a media path built from the record. */
const LOCATOR = { section_tipo: 'test3', section_id: '1', component_tipo: 'test99' };
const tokens: string[] = [];

async function tagRequest(userId: number, isGlobalAdmin: boolean): Promise<Response> {
	const token = createSession(userId, `zz_tag_${userId}`, isGlobalAdmin);
	tokens.push(token);
	const url = new URL(
		`http://localhost/dedalo/core/component_text_area/tag/?id=${encodeURIComponent(JSON.stringify(LOCATOR))}`,
	);
	const request = new Request(url, { headers: { cookie: `${SESSION_COOKIE}=${token}` } });
	const warn = console.warn;
	console.warn = () => {};
	try {
		return await handleTagRequest(request, url);
	} finally {
		console.warn = warn;
	}
}

beforeAll(async () => {
	await assertTestDatabase('tag_endpoint_read_door_native');
	await installAclIdentityFixture();
});

afterAll(async () => {
	for (const token of tokens) destroySession(token);
	await removeAclIdentityFixture();
});

describe('the locator branch runs the record read door', () => {
	test('control: root is redirected to the record’s media path', async () => {
		const response = await tagRequest(-1, true);
		expect(response.status).toBe(302);
		expect(response.headers.get('location') ?? '').toContain('test99');
	});

	test('a session WITHOUT the pair grant gets the generic 404 and no Location', async () => {
		const response = await tagRequest(ACL_NON_ADMIN_USER_ID, false);
		expect(response.status).toBe(404);
		expect(response.headers.get('location')).toBe(null);
	});
});

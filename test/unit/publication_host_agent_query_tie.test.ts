/**
 * THE ENGINE'S AGENT QUERY GRAMMAR IS TIED TO THE AGENT'S OWN (second review of C7b, S3 #7).
 *
 * transport.ts AGENT_QUERY_GRAMMAR judges every query the engine sends and every cursor the agent
 * answers, and agent_client.ts asks fixed page sizes. They are hand copies of the agent's rules
 * (media/grammar.ts MARKER_KEY, media/copy.ts MANIFEST_MAX_LIMIT). If the agent narrows its limit or
 * widens its key, the scripted agent in the markers/manifest gates keeps answering, while the real
 * one answers body_invalid or a `next` the engine refuses: every copy round on that host fails.
 * This gate pins the two sides together by OUTCOME: each value the engine sends passes the agent's
 * own check, and every key the agent would page by passes the engine's check.
 */
import { describe, expect, test } from 'bun:test';
import { MANIFEST_MAX_LIMIT } from '../../publication/host_agent/src/media/copy.ts';
import { MARKER_KEY } from '../../publication/host_agent/src/media/grammar.ts';
import {
	MEDIA_MANIFEST_PAGE_LIMIT,
	MEDIA_MARKERS_PAGE_LIMIT,
} from '../../src/core/publication_host/agent_client.ts';
import { AGENT_QUERY_GRAMMAR } from '../../src/core/publication_host/transport.ts';

const markers = AGENT_QUERY_GRAMMAR['/v1/media/markers'];
const manifest = AGENT_QUERY_GRAMMAR['/v1/media/manifest'];

describe('engine page sizes are within the agent limit, and the engine grammar accepts them', () => {
	for (const [route, limit, rule] of [
		['/v1/media/markers', MEDIA_MARKERS_PAGE_LIMIT, markers?.limit],
		['/v1/media/manifest', MEDIA_MANIFEST_PAGE_LIMIT, manifest?.limit],
	] as const) {
		test(route, () => {
			expect(limit).toBeGreaterThanOrEqual(1);
			expect(limit).toBeLessThanOrEqual(MANIFEST_MAX_LIMIT); // the agent: 1..MANIFEST_MAX_LIMIT
			expect(rule?.test(String(limit))).toBe(true);
		});
	}
});

describe("the markers cursor: the engine's rule and the agent's MARKER_KEY agree", () => {
	test('same rule', () => {
		const cursor = markers?.cursor;
		expect(cursor).toBeInstanceOf(RegExp);
		expect((cursor as RegExp).source).toBe(MARKER_KEY.source);
		expect((cursor as RegExp).flags).toBe(MARKER_KEY.flags);
	});
	// an outcome sample, so the gate does not stand on the spelling alone
	for (const key of [
		'rsc37_1',
		'test3_99',
		'a_0',
		'RSC37_1',
		'rsc-37_1',
		'rsc37_',
		'_1',
		'rsc37_1/x',
		'',
	]) {
		test(JSON.stringify(key), () => {
			expect(markers?.cursor?.test(key)).toBe(MARKER_KEY.test(key));
		});
	}
});

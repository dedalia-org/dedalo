/**
 * RCY-355 (the engine side of RCX-210) — the `pub/` markers of a copy host page through
 * `media.markers`; no manifest page carries them.
 *
 * Before: every manifest walk's FIRST page carried every marker, under the door's 16 MiB
 * response cap. Past ~0.8–1M published records that page outgrew the cap and every copy round,
 * deletion verification and stray-marker withdrawal of that host failed, forever. The agent
 * grew `GET /v1/media/markers` and `markers=0`; the engine never used them.
 *
 * Pinned through the REAL door (transport.ts, a unix-socket scripted agent):
 *  - an agent holding MORE THAN 16 MiB of markers converges: `hostMediaMarkers` and
 *    `hostMediaManifest` return every key. The scripted agent answers a manifest asked
 *    WITHOUT `markers=0` the way the agent does — every marker on the first page — so a door
 *    that stops asking `markers=0` fails on the response cap (red);
 *  - the walk is bounded like the manifest walk: a cursor that does not advance (repeated or
 *    earlier) is refused, so is an endless agent past the pages / count ceilings;
 *  - the door's grammar admits exactly the two new query shapes.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
	collectMediaMarkers,
	forgetPairing,
	hostMediaManifest,
	hostMediaMarkers,
	MEDIA_MARKERS_PAGE_LIMIT,
	type MediaMarkersPage,
	mediaMarkersBounds,
	parseMediaMarkersPage,
} from '../../src/core/publication_host/agent_client.ts';
import {
	type PublicationHostRecord,
	saveRegistry,
} from '../../src/core/publication_host/registry.ts';
import { writeHostSecrets } from '../../src/core/publication_host/secrets.ts';
import {
	AGENT_BASE_PATH,
	AGENT_PATHS,
	AGENT_QUERY_GRAMMAR,
} from '../../src/core/publication_host/transport.ts';
import { useScratchPublicationHostsBase } from '../helpers/publication_host_fixtures.ts';
import {
	type MockAgent,
	mockFingerprint,
	type RecordedRequest,
	startMockAgent,
} from '../helpers/publication_host_mock_agent.ts';

const INSTANCE = 'test';
const TOKEN = `token-m-${'m'.repeat(40)}`;
const HOST = 'markers_pub';
const SHA = 'a'.repeat(64);
const SIXTEEN_MIB = 16 * 1024 * 1024;

let scratch: { base: string; dispose: () => void } | null = null;
let sockRoot = '';
let agent: MockAgent;
let logSpy: ReturnType<typeof spyOn>;

function hostRecord(): PublicationHostRecord {
	return {
		name: HOST,
		instance: INSTANCE,
		fingerprint: mockFingerprint(INSTANCE, TOKEN),
		address: { kind: 'unix', socket: join(sockRoot, 'agent.sock') },
		public_url: null,
		qualities: null,
		probe: { published: null, unpublished: null },
		paired_at: '2026-12-11T00:00:00.000Z',
	};
}

beforeAll(() => {
	logSpy = spyOn(console, 'error').mockImplementation(() => {});
	scratch = useScratchPublicationHostsBase();
	sockRoot = mkdtempSync('/tmp/phmk-');
	agent = startMockAgent({ kind: 'unix', socket: join(sockRoot, 'agent.sock') }, INSTANCE, TOKEN);
	saveRegistry({ version: 1, hosts: [hostRecord()] });
	writeHostSecrets(HOST, TOKEN, null);
});

beforeEach(() => {
	agent.reset();
	forgetPairing(HOST);
});

afterAll(() => {
	agent?.stop();
	scratch?.dispose();
	rmSync(sockRoot, { recursive: true, force: true });
	logSpy?.mockRestore();
});

const query = (request: RecordedRequest) => new URLSearchParams(request.query);
const requestsTo = (route: string) =>
	agent.requests.filter((r) => r.path === `${AGENT_BASE_PATH}${route}`);

/** `count` sorted keys, `test3_<n>` zero-padded so lexical order is numeric order. */
function sortedKeys(count: number): string[] {
	return Array.from({ length: count }, (_, index) => `test3_${String(index).padStart(7, '0')}`);
}

/**
 * An agent with `keys` markers and one file: media.markers paged by key exactly as the agent
 * pages (publication/host_agent/src/media/copy.ts mediaMarkers), and media.manifest leaving
 * the markers off only when asked `markers=0` — without it, every marker on the first page.
 */
function scriptHonestAgent(keys: readonly string[]): void {
	agent.reply('GET', '/v1/media/markers', (request) => {
		const cursor = query(request).get('cursor');
		const limit = Number(query(request).get('limit'));
		const start = cursor === null ? 0 : keys.findIndex((key) => key > cursor);
		const from = start === -1 ? keys.length : start;
		const page = keys.slice(from, from + limit);
		const more = keys.length > from + limit;
		return { status: 200, body: { markers: page, next: more ? page[page.length - 1] : null } };
	});
	agent.reply('GET', '/v1/media/manifest', (request) => ({
		status: 200,
		body: {
			entries: [{ path: 'image/1.5MB/0/x_test3_0000001.jpg', size: 3, sha256: SHA }],
			irregular: [],
			markers: query(request).get('markers') === '0' ? [] : keys,
			next: null,
		},
	}));
}

describe('RCY-355: more than 16 MiB of markers converge through media.markers', () => {
	// ~1.2M keys of 14 characters: ≈ 20 MB as one JSON list — past the door's 16 MiB cap.
	const KEYS = sortedKeys(1_200_000);

	test('the situation is real: the markers as ONE list are past the 16 MiB response cap', () => {
		expect(Buffer.byteLength(JSON.stringify(KEYS))).toBeGreaterThan(SIXTEEN_MIB);
		expect(KEYS.length).toBeLessThanOrEqual(mediaMarkersBounds().maxEntries);
	});

	test('hostMediaMarkers returns every key, page by page, each page bounded', async () => {
		scriptHonestAgent(KEYS);
		const markers = await hostMediaMarkers(HOST);
		expect(markers.length).toBe(KEYS.length);
		expect(markers[0]).toBe(KEYS[0]);
		expect(markers[markers.length - 1]).toBe(KEYS[KEYS.length - 1]);
		const pages = requestsTo('/v1/media/markers');
		expect(pages.length).toBe(Math.ceil(KEYS.length / MEDIA_MARKERS_PAGE_LIMIT));
		expect(query(pages[0] as RecordedRequest).get('cursor')).toBeNull();
		expect(query(pages[1] as RecordedRequest).get('cursor')).toBe(
			KEYS[MEDIA_MARKERS_PAGE_LIMIT - 1] as string,
		);
		// never a manifest page for the markers
		expect(requestsTo('/v1/media/manifest')).toEqual([]);
	}, 120_000);

	test('hostMediaManifest: every marker AND the files; every manifest page asked markers=0', async () => {
		scriptHonestAgent(KEYS);
		const manifest = await hostMediaManifest(HOST);
		expect(manifest.markers.length).toBe(KEYS.length);
		expect(manifest.entries.map((entry) => entry.path)).toEqual([
			'image/1.5MB/0/x_test3_0000001.jpg',
		]);
		const manifestPages = requestsTo('/v1/media/manifest');
		expect(manifestPages.length).toBeGreaterThan(0);
		for (const page of manifestPages) expect(query(page).get('markers')).toBe('0');
	}, 120_000);
});

describe('the markers walk is bounded like the manifest walk', () => {
	const BOUNDS = { maxEntries: 50, maxChars: 4_000, maxPages: 6 };

	test('a REPEATED cursor is refused (a looping agent never hangs a reconcile)', async () => {
		let asked = 0;
		const looping = async (): Promise<MediaMarkersPage> => {
			asked += 1;
			return { markers: ['test3_1'], next: 'test3_1' };
		};
		await expect(collectMediaMarkers(looping, 'h', BOUNDS)).rejects.toMatchObject({
			code: 'publication_host.failed',
			message: expect.stringContaining('does not advance'),
		});
		expect(asked).toBe(2);
	});

	test('a cursor that goes BACK is refused too (keys are sorted: an honest cursor only grows)', async () => {
		const pages: Record<string, MediaMarkersPage> = {
			'': { markers: ['test3_5'], next: 'test3_5' },
			test3_5: { markers: ['test3_6'], next: 'test3_2' },
			test3_2: { markers: ['test3_3'], next: 'test3_5' },
		};
		await expect(
			collectMediaMarkers(async (cursor) => pages[cursor ?? ''] as MediaMarkersPage, 'h', BOUNDS),
		).rejects.toMatchObject({ message: expect.stringContaining('"test3_2" does not advance') });
	});

	test('fresh, advancing cursors forever: refused past maxPages / maxEntries', async () => {
		let asked = 0;
		const emptyForever = async (): Promise<MediaMarkersPage> => {
			asked += 1;
			return { markers: [], next: `test3_${asked}` };
		};
		await expect(collectMediaMarkers(emptyForever, 'h', BOUNDS)).rejects.toMatchObject({
			message: expect.stringContaining('more than 6 pages'),
		});
		expect(asked).toBe(BOUNDS.maxPages + 1);
		asked = 0;
		const fullForever = async (): Promise<MediaMarkersPage> => {
			asked += 1;
			const markers = Array.from({ length: 20 }, (_, i) => `test3_${asked * 100 + i}`);
			return { markers, next: markers[markers.length - 1] as string };
		};
		// RCZ-188: the refusal names the operator key that governs the markers walk too.
		await expect(collectMediaMarkers(fullForever, 'h', BOUNDS)).rejects.toMatchObject({
			message: expect.stringContaining(
				'more than 50 entries (DEDALO_PUBLICATION_MEDIA_MANIFEST_MAX_ENTRIES)',
			),
		});
	});

	test('the default bounds are the operator ceilings, paged by the markers page size', () => {
		const pinned = {
			mediaManifestMaxEntries: 3 * MEDIA_MARKERS_PAGE_LIMIT + 7,
			mediaManifestMaxChars: 1 << 24,
		};
		expect(mediaMarkersBounds(pinned)).toEqual({
			maxEntries: pinned.mediaManifestMaxEntries,
			maxChars: pinned.mediaManifestMaxChars,
			maxPages: 5, // ⌈15007 / 5000⌉ + 1
		});
	});

	test('a malformed page is publication_host.failed; next must be a key the door can send back', () => {
		for (const body of [
			null,
			{},
			{ markers: 'x', next: null },
			{ markers: [1], next: null },
			{ markers: [], next: 'not a key' },
			{ markers: [], next: 5 },
		]) {
			expect(() => parseMediaMarkersPage(body), JSON.stringify(body)).toThrow();
		}
		expect(parseMediaMarkersPage({ markers: ['test3_1'], next: 'test3_1' })).toEqual({
			markers: ['test3_1'],
			next: 'test3_1',
		});
	});
});

describe('the door', () => {
	test('media.markers is a route; markers=0 the only manifest marker value; the markers cursor is a key', () => {
		expect(AGENT_PATHS).toContain('/v1/media/markers');
		const manifest = AGENT_QUERY_GRAMMAR['/v1/media/manifest'];
		expect(manifest?.markers?.test('0')).toBe(true);
		for (const bad of ['1', '', 'false', '00']) expect(manifest?.markers?.test(bad)).toBe(false);
		const markers = AGENT_QUERY_GRAMMAR['/v1/media/markers'];
		expect(markers?.cursor?.test('test3_1')).toBe(true);
		expect(markers?.cursor?.test('../x')).toBe(false);
		expect(markers?.limit?.test(String(MEDIA_MARKERS_PAGE_LIMIT))).toBe(true);
	});
});

/**
 * media.manifest WIRE (engine side) — the page parser and the cursor collector behind
 * hostMediaManifest (publication-host copy mode). Pure halves only: the network half
 * goes through the phase-3 door (transport.ts, whose query grammar the door gate pins)
 * and is exercised by the phase-5 drill.
 */

import { describe, expect, test } from 'bun:test';
import { config } from '../../src/config/config.ts';
import {
	collectMediaManifest,
	MEDIA_MANIFEST_PAGE_LIMIT,
	type MediaManifestPage,
	mediaManifestBounds,
	parseMediaManifestPage,
	walkMediaManifest,
} from '../../src/core/publication_host/agent_client.ts';

const SHA = 'a'.repeat(64);

function codeOf(fn: () => unknown): string | undefined {
	try {
		fn();
	} catch (error) {
		return (error as { code?: string }).code;
	}
	return undefined;
}

describe('parseMediaManifestPage', () => {
	test('a first page carries entries, irregular paths, markers and a cursor', () => {
		const body = {
			entries: [{ path: 'av/404/x_test3_1.mp4', size: 3, sha256: SHA }],
			irregular: ['av/404/link_test3_1.mp4'],
			markers: ['test3_1'],
			next: 'c1',
		};
		expect(parseMediaManifestPage(body, true)).toEqual(body);
	});

	test('markers on a later page are ignored (first page only, per the wire); irregular is kept on every page', () => {
		const page = parseMediaManifestPage(
			{ entries: [], irregular: ['image/.DS_Store'], markers: ['test3_1'], next: null },
			false,
		);
		expect(page.markers).toEqual([]);
		expect(page.irregular).toEqual(['image/.DS_Store']);
	});

	test('a malformed page is publication_host.failed', () => {
		const ok = { entries: [], irregular: [], markers: [], next: null };
		const bad: unknown[] = [
			null,
			'text',
			{},
			[],
			{ ...ok, entries: [{ path: 1, size: 1, sha256: SHA }] },
			{ ...ok, entries: [{ path: 'p', size: '1', sha256: SHA }] },
			{ ...ok, markers: [1] },
			{ ...ok, next: 5 },
			{ ...ok, next: 'bad cursor/with spaces' },
			{ ...ok, next: '' },
			{ entries: [], markers: [], next: null }, // irregular missing: a stray would vanish
			{ ...ok, irregular: [1] },
			{ entries: [], irregular: [], next: null }, // markers missing
		];
		expect(bad.length).toBeGreaterThan(10); // anti-vacuity: the refusal table is populated
		for (const body of bad) {
			expect(
				codeOf(() => parseMediaManifestPage(body, true)),
				JSON.stringify(body),
			).toBe('publication_host.failed');
		}
	});
});

describe('collectMediaManifest', () => {
	test('follows cursors to the end; markers come from the first page; irregular from all', async () => {
		const pages = new Map<string | null, MediaManifestPage>([
			[
				null,
				{
					entries: [{ path: 'a', size: 1, sha256: SHA }],
					irregular: ['a.lnk'],
					markers: ['test3_1'],
					next: 'c1',
				},
			],
			[
				'c1',
				{ entries: [{ path: 'b', size: 2, sha256: SHA }], irregular: [], markers: [], next: 'c2' },
			],
			['c2', { entries: [], irregular: ['z/.x'], markers: [], next: null }],
		]);
		const asked: (string | null)[] = [];
		const manifest = await collectMediaManifest(async (cursor) => {
			asked.push(cursor);
			return pages.get(cursor) as MediaManifestPage;
		});
		expect(asked).toEqual([null, 'c1', 'c2']);
		expect(manifest).toEqual({
			entries: [
				{ path: 'a', size: 1, sha256: SHA },
				{ path: 'b', size: 2, sha256: SHA },
			],
			irregular: ['a.lnk', 'z/.x'],
			markers: ['test3_1'],
		});
	});

	test('a repeated cursor is refused (an agent paging in a loop never hangs the reconcile)', async () => {
		await expect(
			collectMediaManifest(async () => ({ entries: [], irregular: [], markers: [], next: 'c1' })),
		).rejects.toMatchObject({ code: 'publication_host.failed' });
	});
});

describe('RCX-077: the manifest walk is bounded — an agent cannot fill the work heap', () => {
	const BOUNDS = { maxEntries: 50, maxChars: 4_000, maxPages: 6 };
	/** An agent answering `perPage` entries of `pathLength` chars per page, fresh cursors forever. */
	function endlessAgent(perPage: number, pathLength = 8) {
		let asked = 0;
		const fetchPage = async (): Promise<MediaManifestPage> => {
			asked += 1;
			const entries = Array.from({ length: perPage }, (_, index) => ({
				path: `${String(asked).padStart(4, '0')}${String(index).padStart(4, '0')}`.padEnd(
					pathLength,
					'p',
				),
				size: 1,
				sha256: SHA,
			}));
			return { entries, irregular: [], markers: [], next: `c${asked}` };
		};
		return { fetchPage, asked: () => asked };
	}

	test('fresh cursors with EMPTY pages: refused past maxPages, nothing fetched beyond', async () => {
		const agent = endlessAgent(0);
		await expect(collectMediaManifest(agent.fetchPage, 'h', BOUNDS)).rejects.toMatchObject({
			code: 'publication_host.failed',
			message: expect.stringContaining('more than 6 pages'),
		});
		expect(agent.asked()).toBe(BOUNDS.maxPages + 1);
	});

	test('fresh cursors with full pages: refused past maxEntries', async () => {
		const agent = endlessAgent(20);
		await expect(collectMediaManifest(agent.fetchPage, 'h', BOUNDS)).rejects.toMatchObject({
			code: 'publication_host.failed',
			message: expect.stringContaining('more than 50 entries'),
		});
		expect(agent.asked()).toBe(3);
	});

	test('irregular paths count as entries (a planted-link flood is a flood)', async () => {
		let asked = 0;
		const fetchPage = async (): Promise<MediaManifestPage> => {
			asked += 1;
			const irregular = Array.from({ length: 20 }, (_, index) => `l${asked}_${index}`);
			return { entries: [], irregular, markers: [], next: `c${asked}` };
		};
		await expect(collectMediaManifest(fetchPage, 'h', BOUNDS)).rejects.toMatchObject({
			message: expect.stringContaining('more than 50 entries'),
		});
		expect(asked).toBe(3);
	});

	test('long paths within the entry count: refused past maxChars (irregular counted too)', async () => {
		const agent = endlessAgent(5, 900);
		await expect(collectMediaManifest(agent.fetchPage, 'h', BOUNDS)).rejects.toMatchObject({
			message: expect.stringContaining('more than 4000 path characters'),
		});
		const irregularOnly = async (): Promise<MediaManifestPage> => ({
			entries: [],
			irregular: ['x'.repeat(4_001)],
			markers: [],
			next: null,
		});
		await expect(collectMediaManifest(irregularOnly, 'h', BOUNDS)).rejects.toMatchObject({
			code: 'publication_host.failed',
		});
	});

	test('a manifest exactly AT its bounds is read whole', async () => {
		let asked = 0;
		const fetchPage = async (): Promise<MediaManifestPage> => {
			asked += 1;
			const entries = Array.from({ length: 10 }, (_, index) => ({
				path: `p${asked}_${index}`,
				size: 1,
				sha256: SHA,
			}));
			return { entries, irregular: [], markers: [], next: asked < 5 ? `c${asked}` : null };
		};
		const manifest = await collectMediaManifest(fetchPage, 'h', BOUNDS);
		expect(manifest.entries.length).toBe(BOUNDS.maxEntries);
	});

	test('the probe walk stops at the page that holds the path', async () => {
		const agent = endlessAgent(3);
		let held = false;
		await walkMediaManifest(
			agent.fetchPage,
			(page) => {
				held = page.entries.some((entry) => entry.path === '00020001');
				return held;
			},
			'h',
			BOUNDS,
		);
		expect(held).toBe(true);
		expect(agent.asked()).toBe(2);
	});

	test('the operator bounds: the two catalog keys, pages derived from the page limit', () => {
		const bounds = mediaManifestBounds();
		expect(bounds.maxEntries).toBe(config.ops.mediaManifestMaxEntries);
		expect(bounds.maxChars).toBe(config.ops.mediaManifestMaxChars);
		expect(bounds.maxPages).toBe(Math.ceil(bounds.maxEntries / MEDIA_MANIFEST_PAGE_LIMIT) + 1);
		expect(bounds.maxEntries).toBeGreaterThanOrEqual(10_000);
	});
});

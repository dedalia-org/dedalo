/**
 * media.manifest WIRE (engine side) — the page parser and the cursor collector behind
 * hostMediaManifest (publication-host copy mode). Pure halves only: the network half
 * goes through the phase-3 door (transport.ts, whose query grammar the door gate pins)
 * and is exercised by the phase-5 drill. The PROBE's paged question through that door
 * (`hostMediaManifestHolds` against a cursor-paging mock agent) is gated in
 * publication_host_agent_client_native (RCX-077 review fold 53720755a3 #1).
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
import {
	floodPage,
	floodPageNumber,
	floodPlan,
} from '../helpers/publication_host_manifest_flood.ts';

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

	test('ONE page past the spread-argument limit is collected, never a RangeError', async () => {
		// review fold 64a71bb8f0 #2/#4: an operator may raise the ceilings past what one
		// call can spread (Bun ≈ 1M arguments); push(...page.x) then threw a RangeError
		// instead of collecting (or refusing with the typed failure). 1.2M one-char
		// irregular paths, inside explicit bounds that admit them.
		const size = 1_200_000;
		const oversize = new Array<string>(size).fill('x');
		const spread = (): number => [].concat().push(...(oversize as never[]));
		expect(spread, 'the page no longer passes the spread limit — enlarge it').toThrow(RangeError);
		const bounds = { maxEntries: size, maxChars: size * 2, maxPages: 2 };
		const manifest = await collectMediaManifest(
			async () => ({ entries: [], irregular: oversize, markers: [], next: null }),
			'h',
			bounds,
		);
		expect(manifest.irregular.length).toBe(size);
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

	/**
	 * THE OPERATOR'S BOUNDS, BY OUTCOME (review fold 53720755a3 #2): an HONEST agent — full
	 * pages of the asked limit up to exactly the operator's entry ceiling, then the one
	 * trailing empty page with `next: null` — is walked to its end; the same agent paging
	 * ONE more empty page under a fresh cursor is refused. Pages are built lazily and never
	 * held (the walk keeps nothing). The ceilings are PINNED here (review bba2aec7c2
	 * addendum S3 #2): the derivation is proved on values the test owns — an entry ceiling
	 * that is not a multiple of the page limit, so the last full-or-partial page counts —
	 * never on whatever the host's ../private/.env sets.
	 */
	test("the operator's bounds admit an honest agent at exactly its ceiling, and not one empty page more", async () => {
		// the default reads the operator's keys (the wiring), whatever their values
		expect(mediaManifestBounds()).toEqual(mediaManifestBounds(config.ops));
		expect(mediaManifestBounds().maxEntries).toBe(config.ops.mediaManifestMaxEntries);
		const PINNED = {
			mediaManifestMaxEntries: 3 * MEDIA_MANIFEST_PAGE_LIMIT + 7,
			mediaManifestMaxChars: 64 * 1024 * 1024,
		};
		const bounds = mediaManifestBounds(PINNED);
		expect(bounds).toEqual({
			maxEntries: PINNED.mediaManifestMaxEntries,
			maxChars: PINNED.mediaManifestMaxChars,
			maxPages: 5, // ⌈3007 / 1000⌉ + 1
		});
		const entry = { path: 'p', size: 1, sha256: SHA };
		// the char ceiling does not bind first for this agent (else it would be the one tested)
		expect(bounds.maxEntries * (entry.path.length + SHA.length)).toBeLessThanOrEqual(
			bounds.maxChars,
		);
		const fullPages = Math.ceil(bounds.maxEntries / MEDIA_MANIFEST_PAGE_LIMIT);
		const full = Array.from({ length: MEDIA_MANIFEST_PAGE_LIMIT }, () => entry);
		const honest = (trailingEmpty: number) => {
			let asked = 0;
			return {
				asked: () => asked,
				fetchPage: async (): Promise<MediaManifestPage> => {
					asked += 1;
					const listed = Math.min(
						MEDIA_MANIFEST_PAGE_LIMIT,
						Math.max(0, bounds.maxEntries - (asked - 1) * MEDIA_MANIFEST_PAGE_LIMIT),
					);
					const entries = listed === MEDIA_MANIFEST_PAGE_LIMIT ? full : full.slice(0, listed);
					const last = asked >= fullPages + trailingEmpty;
					return { entries, irregular: [], markers: [], next: last ? null : `c${asked}` };
				},
			};
		};
		const exact = honest(1);
		await walkMediaManifest(exact.fetchPage, () => false, 'h', bounds);
		expect(exact.asked()).toBe(fullPages + 1);
		const oneMore = honest(2);
		await expect(
			walkMediaManifest(oneMore.fetchPage, () => false, 'h', bounds),
		).rejects.toMatchObject({
			code: 'publication_host.failed',
			message: expect.stringContaining('pages'),
		});
		expect(oneMore.asked()).toBe(fullPages + 2);
	});
});

/**
 * THE DEFAULT BOUNDS, BY OUTCOME (review fold 82941672dc S2): the production callers pass
 * NO bounds, so each door's default is gated here — a walk / collect over a flood that
 * reaches the operator's ceiling (test/helpers/publication_host_manifest_flood.ts) fails
 * at exactly the request the explicit operator bounds fail at, with the same reason. Red
 * when a door's `bounds = mediaManifestBounds()` default is unbounded (the flood then ENDS
 * and the walk returns) or collect stops forwarding its bounds.
 */
describe('RCX-077: the DEFAULT bounds (no bounds passed) are the operator ceilings', () => {
	test('walkMediaManifest without bounds refuses the flood where the operator bounds do', async () => {
		const plan = await floodPlan();
		expect(plan.failsAt).toBeGreaterThan(1);
		let requests = 0;
		await expect(
			walkMediaManifest(
				async (cursor) => {
					requests += 1;
					return floodPage(floodPageNumber(cursor), plan);
				},
				() => false,
				'h',
			),
		).rejects.toMatchObject({
			code: 'publication_host.failed',
			message: expect.stringContaining(plan.reason),
		});
		expect(requests).toBe(plan.failsAt);
	}, 60_000);

	test('collectMediaManifest without bounds refuses the flood where the operator bounds do', async () => {
		const plan = await floodPlan();
		let requests = 0;
		await expect(
			collectMediaManifest(async (cursor) => {
				requests += 1;
				return floodPage(floodPageNumber(cursor), plan);
			}, 'h'),
		).rejects.toMatchObject({
			code: 'publication_host.failed',
			message: expect.stringContaining(plan.reason),
		});
		expect(requests).toBe(plan.failsAt);
	}, 60_000);
});

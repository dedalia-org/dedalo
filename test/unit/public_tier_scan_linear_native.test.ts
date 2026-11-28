/**
 * RCD-36 — the public-tier reconcile scan groups the marker store / per-record
 * file directory per section in LINEAR time.
 *
 * Was: `map.set(k, [...(map.get(k) ?? []), x])` once per marker and once per
 * file — every append copied the whole group, so one (table, section) of n
 * markers cost n²/2 element copies (300k markers ≈ 4.5e10: a post-restore
 * dry run / maintenance reconcile took hours).
 *
 * Situation: a scratch marker store (tmp dir, the media_index test seam) of
 * N markers of ONE unknown scratch section `zzqtier1` (no ontology node → every
 * marker is an `unknown_section` ghost, no matrix row read, nothing written),
 * scanned with the scope narrowed to it. Outcomes:
 *   L1 the scan reports exactly the N ghosts, ids intact, within a bound the
 *      spread-copy grouping cannot meet (it alone spends seconds at this N);
 *   L2 the shared grouping door (`appendToGroup`, also used by the file-store
 *      loop) appends 150k items within a bound quadratic growth cannot meet,
 *      keeping order and identity of the group.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
	appendToGroup,
	scanPublicTier,
} from '../../src/diffusion/targets/mariadb/public_tier_reconcile.ts';
import { overrideMediaIndexBaseForTests } from '../../src/diffusion/targets/mediastore/media_index.ts';

const SCRATCH_TIPO = 'zzqtier1';
const MARKERS = 60_000;
const SCAN_BOUND_MS = 1500;
const GROUP_ITEMS = 150_000;
const GROUP_BOUND_MS = 250;

let base = '';

beforeAll(async () => {
	base = await fs.mkdtemp(path.join(os.tmpdir(), 'zzqtier_'));
	const tableDir = path.join(base, 'dbs', 'zzqtier_db', 'zzqtier_table');
	await fs.mkdir(tableDir, { recursive: true });
	const names = Array.from({ length: MARKERS }, (_, index) => `${SCRATCH_TIPO}_${index + 1}`);
	for (let start = 0; start < names.length; start += 2000) {
		await Promise.all(
			names.slice(start, start + 2000).map((name) => fs.writeFile(path.join(tableDir, name), '')),
		);
	}
	overrideMediaIndexBaseForTests(base);
}, 120_000);

afterAll(async () => {
	overrideMediaIndexBaseForTests(null);
	if (base !== '') await fs.rm(base, { recursive: true, force: true });
});

describe('RCD-36 — public-tier scan grouping is linear', () => {
	test('L1 a 60k-marker section is scanned whole, inside a linear bound', async () => {
		// Warm the per-tipo caches (ontology lookups) outside the timed run.
		await scanPublicTier([SCRATCH_TIPO]);
		const started = performance.now();
		const scan = await scanPublicTier([SCRATCH_TIPO]);
		const elapsed = performance.now() - started;
		const ghosts = scan.ghosts.filter((ghost) => ghost.section_tipo === SCRATCH_TIPO);
		expect(scan.examined.markers).toBe(MARKERS);
		expect(ghosts.length).toBe(MARKERS);
		expect(ghosts.every((ghost) => ghost.store === 'marker')).toBe(true);
		expect(ghosts.every((ghost) => ghost.reason === 'unknown_section')).toBe(true);
		const ids = new Set(ghosts.map((ghost) => ghost.section_id));
		expect(ids.size).toBe(MARKERS);
		expect(ids.has(1)).toBe(true);
		expect(ids.has(MARKERS)).toBe(true);
		expect(elapsed).toBeLessThan(SCAN_BOUND_MS);
	}, 60_000);

	test('L2 appendToGroup grows a 150k group in linear time, order kept', () => {
		const groups = new Map<string, number[]>();
		const started = performance.now();
		for (let index = 0; index < GROUP_ITEMS; index++) {
			appendToGroup(groups, index % 3 === 0 ? 'a' : 'b', index);
		}
		const elapsed = performance.now() - started;
		const a = groups.get('a') as number[];
		const b = groups.get('b') as number[];
		expect(a.length + b.length).toBe(GROUP_ITEMS);
		expect(a.slice(0, 3)).toEqual([0, 3, 6]);
		expect(b.slice(0, 3)).toEqual([1, 2, 4]);
		expect(a.at(-1)).toBe(149_997);
		expect(elapsed).toBeLessThan(GROUP_BOUND_MS);
	}, 60_000);
});

/**
 * RCY-415 — `publication_hosts.propose_probe` READS at most its budget of directory entries.
 *
 * The REQUEST_BOUNDED census (maintenance_door_unbounded_native) classes the door as "lists
 * at most PROBE_PROPOSAL_MAX_ENTRIES directory entries". Before, every directory was read
 * WHOLE (`readdir` + sort) and only the visits were counted, so a flat public-quality folder
 * cost the folder. These legs MEASURE the bound instead of trusting the sentence:
 *
 *   1. the libc lister (`bounded_dir.ts`) lists exactly what `readdir` lists — names, kinds,
 *      dot files, a non-ASCII name, a link reported (never followed), a missing directory;
 *   2. it is INCREMENTAL: a few entries of a large directory cost a small fraction of the
 *      whole listing (Bun's own `opendir` fails this: its first read lists everything);
 *   3. the proposal, over a flat folder far larger than its budget, takes at most the
 *      budget of entries through the lister — and every entry it reports examining came
 *      through that door.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { overrideMediaProtectionPathsForTests } from '../../src/core/media/protection.ts';
import {
	type BoundedDirLister,
	openBoundedDirLister,
} from '../../src/core/publication_host/bounded_dir.ts';
import { proposeProbePaths } from '../../src/core/publication_host/probe.ts';
import type { PublicationHostRecord } from '../../src/core/publication_host/registry.ts';
import { markMediaRoot } from '../helpers/media_scratch_root.ts';
import { scratchDir } from '../helpers/scratch_dir.ts';

const QUALITY = 'image/1.5MB';

let scratch: string;
let media: string;

beforeEach(() => {
	scratch = scratchDir('pubhost_probe_bounded');
	media = markMediaRoot(join(scratch, 'media'));
	overrideMediaProtectionPathsForTests({
		mediaRoot: media,
		authStorePath: join(scratch, 'auth.json'),
	});
});

afterEach(() => {
	overrideMediaProtectionPathsForTests(null);
	rmSync(scratch, { recursive: true, force: true });
});

function record(): PublicationHostRecord {
	return {
		name: 'probe_host',
		instance: 'test',
		fingerprint: 'a'.repeat(64),
		address: { kind: 'unix', socket: '/tmp/dedalo_probe_bounded_absent.sock' },
		public_url: 'https://www.museum.test',
		qualities: [QUALITY],
		probe: { published: null, unpublished: null },
		paired_at: '2026-12-11T00:00:00.000Z',
	};
}

function plantFlat(dir: string, count: number): void {
	mkdirSync(dir, { recursive: true });
	for (let index = 0; index < count; index++)
		writeFileSync(join(dir, `test99_test3_${index}.jpg`), '');
}

/** Every entry the lister hands over, counted; `close` passes through. */
function countingLister(inner: BoundedDirLister): { lister: BoundedDirLister; read: () => number } {
	let read = 0;
	return {
		read: () => read,
		lister: {
			open(path) {
				const cursor = inner.open(path);
				if (cursor === null) return null;
				return {
					next() {
						const entry = cursor.next();
						if (entry !== null) read += 1;
						return entry;
					},
					close: () => cursor.close(),
				};
			},
			close: () => inner.close(),
		},
	};
}

function listAll(lister: BoundedDirLister, dir: string): string[] {
	const cursor = lister.open(dir);
	if (cursor === null) throw new Error(`could not open ${dir}`);
	const out: string[] = [];
	for (let entry = cursor.next(); entry !== null; entry = cursor.next())
		out.push(`${entry.name}:${entry.kind}`);
	cursor.close();
	return out.sort();
}

describe('bounded_dir: the libc lister lists what readdir lists', () => {
	test('names and kinds equal readdir: files, dot files, a non-ASCII name, a directory, links (never followed)', () => {
		const dir = join(scratch, 'mixed');
		mkdirSync(join(dir, 'sub'), { recursive: true });
		for (const name of ['.hidden', 'é ñ.jpg', 'plain.jpg', 'x'.repeat(255)])
			writeFileSync(join(dir, name), '');
		symlinkSync(join(dir, 'sub'), join(dir, 'dir_link'));
		symlinkSync(join(dir, 'plain.jpg'), join(dir, 'file_link'));
		const expected = readdirSync(dir, { withFileTypes: true })
			.map((d) => `${d.name}:${d.isDirectory() ? 'directory' : d.isFile() ? 'file' : 'other'}`)
			.sort();
		const lister = openBoundedDirLister();
		try {
			expect(listAll(lister, dir)).toEqual(expected);
			expect(listAll(lister, join(dir, 'sub'))).toEqual([]);
			expect(lister.open(join(scratch, 'not_there'))).toBeNull();
			expect(lister.open(join(dir, 'plain.jpg'))).toBeNull();
		} finally {
			lister.close();
		}
		expect(expected).toContain('dir_link:other');
		expect(expected).toContain('file_link:other');
	});

	test('INCREMENTAL: five entries of a 20 000-entry directory cost a small fraction of listing it', () => {
		const dir = join(scratch, 'flat');
		plantFlat(dir, 20_000);
		const lister = openBoundedDirLister();
		try {
			const best = (run: () => void): number => {
				let min = Number.POSITIVE_INFINITY;
				// best of 5 (second review of C7b, S3 #8): the minimum sheds a scheduler stall or a GC
				// pause on a loaded runner; the bound below stays whole/4 (a lister that reads half the
				// directory first must still go red)
				for (let attempt = 0; attempt < 5; attempt++) {
					const started = performance.now();
					run();
					min = Math.min(min, performance.now() - started);
				}
				return min;
			};
			expect(listAll(lister, dir)).toHaveLength(20_000);
			// The yardstick is the CHEAPEST whole listing there is (names only, no kinds): a
			// lister that reads the directory first costs at least that before its first entry.
			const whole = best(() => expect(readdirSync(dir)).toHaveLength(20_000));
			const five = best(() => {
				const cursor = lister.open(dir);
				for (let index = 0; index < 5; index++) expect(cursor?.next()).not.toBeNull();
				cursor?.close();
			});
			// Measured ~0.1-0.4 ms vs ~8 ms (macOS arm64). A lister that reads the whole
			// directory first (Bun's opendir, a readdir inside `open`) costs at least `whole`.
			expect(five).toBeLessThan(whole / 4);
		} finally {
			lister.close();
		}
	});
});

describe('proposeProbePaths: entries READ never exceed the budget (RCY-415)', () => {
	test('a flat quality folder of 3 000 files, a budget of 40: at most 40 entries read, all through the lister', async () => {
		plantFlat(join(media, QUALITY, '0'), 3000);
		const counted = countingLister(openBoundedDirLister());
		const proposal = await proposeProbePaths(record(), 40, counted.lister);
		expect(counted.read()).toBeLessThanOrEqual(40);
		// Non-vacuity: the walk did read, and every entry it reports came through the door.
		expect(proposal.examined).toBe(40);
		expect(counted.read()).toBe(proposal.examined);
		expect(proposal.capped).toBe(true);
		expect(proposal.unpublished).toMatch(/^image\/1\.5MB\/0\/test99_test3_\d+\.jpg$/);
	});

	test('the default budget holds on the default lister too: 6 000 files, examined ≤ PROBE_PROPOSAL_MAX_ENTRIES', async () => {
		mkdirSync(join(media, '.publication', 'pub'), { recursive: true });
		plantFlat(join(media, QUALITY, '0'), 6000);
		const counted = countingLister(openBoundedDirLister());
		const proposal = await proposeProbePaths(record(), undefined, counted.lister);
		// Nothing is published, so the walk never finds both: it runs to the budget.
		expect(proposal).toMatchObject({ published: null, capped: true, examined: 5000 });
		expect(counted.read()).toBe(5000);
	});
});

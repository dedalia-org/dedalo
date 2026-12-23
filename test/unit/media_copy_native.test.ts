/**
 * MEDIA COPY — desired set, local sha cache, planner (publication-host `copy` mode;
 * engineering/PUBLICATION_HOST_SPEC.md §5.2). A MARKED scratch media root, a temp state
 * dir, the generic `test` TLD, no agent and no network: the agent manifest is injected
 * through planCopy's deps seam. Also pins that the module makes NO synchronous fs call:
 * it joins the server's reachable set in Task 9 (sync_io_on_request_path_tripwire).
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CONFIG_CATALOG } from '../../src/config/catalog/index.ts';
import { config } from '../../src/config/config.ts';
import { RUNTIME_PATH_CENSUS } from '../../src/core/install/runtime_paths.ts';
import { overrideMediaProtectionPathsForTests } from '../../src/core/media/protection.ts';
import type { MediaManifest } from '../../src/core/publication_host/agent_client.ts';
import { isAgentMediaRelpath } from '../../src/core/publication_host/transport.ts';
import {
	type AgentManifestView,
	type DesiredFile,
	desiredPublicFiles,
	diffCopyPlan,
	MEDIA_COPY_DELETE_SHARE_MIN_FILES,
	mediaCopyStateDir,
	openShaCache,
	overrideMediaCopyStateDirForTests,
	planCopy,
	publicFileKey,
	refuseMassDeletion,
	refuseVanishedQualities,
	toManifestView,
	type WalkEvidence,
} from '../../src/diffusion/targets/mediastore/media_copy.ts';
import { overrideMediaIndexBaseForTests } from '../../src/diffusion/targets/mediastore/media_index.ts';
import { scratchMediaRoot } from '../helpers/media_scratch_root.ts';
import { stripComments } from '../helpers/strip_comments.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const QUALITIES = ['image/1.5MB', 'av/404'];
const FIXED = new Date('2026-01-01T00:00:00Z');
const IMG1 = 'image/1.5MB/0/test94_test3_1.jpg';
const IMG2 = 'image/1.5MB/0/test94_test3_2.jpg';
const AV1 = 'av/404/test95_test3_1.mp4';

let root: string;
let stateDir: string;

function plant(rel: string, bytes = 'payload'): string {
	const abs = join(root, rel);
	mkdirSync(dirname(abs), { recursive: true });
	writeFileSync(abs, bytes);
	utimesSync(abs, FIXED, FIXED);
	return abs;
}

function publish(key: string): void {
	const dir = join(root, '.publication', 'pub');
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, key), '');
}

function sha(text: string): string {
	return new Bun.CryptoHasher('sha256').update(text).digest('hex');
}

async function collect(files: AsyncIterable<DesiredFile>): Promise<DesiredFile[]> {
	const out: DesiredFile[] = [];
	for await (const file of files) out.push(file);
	return out;
}

function desired(rel: string, key: string): DesiredFile {
	const st = statSync(join(root, rel));
	return { path: rel, key, size: st.size, mtimeMs: st.mtimeMs };
}

function codeOf(fn: () => unknown): string | undefined {
	try {
		fn();
	} catch (error) {
		return (error as { code?: string }).code;
	}
	return undefined;
}

function cacheFile(): string {
	return join(stateDir, 'sha_cache.ndjson');
}

beforeEach(() => {
	root = scratchMediaRoot('dedalo_media_copy_');
	stateDir = mkdtempSync(join(tmpdir(), 'dedalo_media_copy_state_'));
	overrideMediaProtectionPathsForTests({
		mediaRoot: root,
		authStorePath: join(stateDir, 'auth_store'),
	});
	overrideMediaIndexBaseForTests(join(root, '.publication'));
	overrideMediaCopyStateDirForTests(stateDir);
});

afterEach(() => {
	overrideMediaCopyStateDirForTests(null);
	overrideMediaIndexBaseForTests(null);
	overrideMediaProtectionPathsForTests(null);
	rmSync(root, { recursive: true, force: true });
	rmSync(stateDir, { recursive: true, force: true });
});

describe('publicFileKey — Rule B decides, the hardening denials subtract', () => {
	test('a public-quality grammar file at any depth maps to its record key (greedy prefix)', () => {
		expect(publicFileKey(IMG1, QUALITIES)).toBe('test3_1');
		expect(publicFileKey('av/404/deep/x/test95_test3_22_lg-spa.mp4', QUALITIES)).toBe('test3_22');
	});

	test('masters, non-public qualities, an unescaped dot and non-grammar names are not public', () => {
		expect(
			publicFileKey('image/original/0/test94_test3_1.tif', ['image/original', ...QUALITIES]),
		).toBeNull();
		expect(publicFileKey('image/1x5MB/0/test94_test3_1.jpg', QUALITIES)).toBeNull();
		expect(publicFileKey('image/1.5MBX/0/test94_test3_1.jpg', QUALITIES)).toBeNull();
		expect(publicFileKey('image/1.5MB/0/custom_name.jpg', QUALITIES)).toBeNull();
		expect(publicFileKey(IMG1, [])).toBeNull();
	});

	test('what the agent would refuse to hold is never desired: hidden segments, a master tier below the quality', () => {
		expect(publicFileKey('image/1.5MB/0/.x_test3_1.jpg', QUALITIES)).toBeNull();
		expect(publicFileKey('image/1.5MB/.cache/test94_test3_1.jpg', QUALITIES)).toBeNull();
		expect(publicFileKey('image/1.5MB/Original/test94_test3_1.jpg', QUALITIES)).toBeNull();
		expect(publicFileKey('image/1.5MB/modified/test94_test3_1.jpg', QUALITIES)).toBeNull();
	});

	test('working, script and active-document files are never public, in any letter case', () => {
		for (const ext of ['tmp', 'TMP', 'csv', 'deleted', 'import', 'php', 'PHAR', 'html', 'swf']) {
			expect(publicFileKey(`image/1.5MB/0/test94_test3_1.${ext}`, QUALITIES), ext).toBeNull();
		}
	});
});

describe('desiredPublicFiles — pub/ ∩ public files', () => {
	test('yields exactly the published, public, grammar files, with size and mtime', async () => {
		plant(IMG1, 'aaa');
		plant(IMG2); // record test3_2 is NOT published
		plant('image/original/0/test94_test3_1.tif'); // master tier
		plant('image/1.5MB/0/test94_test3_1.tmp'); // working file
		plant('image/1.5MB/0/custom_name.jpg'); // non-grammar (login-only by design)
		plant('image/1.5MB/0/.hidden_test3_1.jpg'); // hidden: the agent refuses to hold it
		plant(AV1, 'vvvvv');
		publish('test3_1');

		expect(await collect(desiredPublicFiles(QUALITIES))).toEqual([
			{ path: IMG1, key: 'test3_1', size: 3, mtimeMs: FIXED.getTime() },
			{ path: AV1, key: 'test3_1', size: 5, mtimeMs: FIXED.getTime() },
		]);
	});

	test('a symlink inside a public quality is never followed (it could point at a master)', async () => {
		const master = plant('image/original/0/test94_test3_1.tif');
		publish('test3_1');
		mkdirSync(join(root, 'image/1.5MB/0'), { recursive: true });
		symlinkSync(master, join(root, IMG1));
		symlinkSync(join(root, 'image/original'), join(root, 'image/1.5MB/linkdir'));

		expect(await collect(desiredPublicFiles(QUALITIES))).toEqual([]);
	});

	test('RCZ-271: an initial_media_path file is desired; a deleted/ store and a master under an initial are not', async () => {
		const INITIAL = 'image/sub/1.5MB/0/test94_test3_7.jpg';
		plant(INITIAL, 'iii');
		plant('image/1.5MB/0/deleted/41/test94_test3_1.jpg', 'retired');
		plant('image/1.5MB/0/Deleted/test94_test3_1.jpg', 'retired');
		plant('image/sub/original/0/test94_test3_7.tif', 'master');
		plant(IMG1, 'aaa');
		publish('test3_1');
		publish('test3_7');
		const evidence: WalkEvidence = new Map();
		const paths = (await collect(desiredPublicFiles(QUALITIES, evidence))).map((f) => f.path);
		expect(paths.sort()).toEqual([IMG1, INITIAL].sort());
		// evidence is per QUALITY FOLDER: the initial path's own, never the plain quality's
		expect(evidence.get('image/1.5MB')).toBe(1);
		expect(evidence.get('image/sub/1.5MB')).toBe(1);
		expect(evidence.get('av/404')).toBe(0);
	});

	test('RCZ-271: a quality whose only files sit under an initial path is not "unmounted", and keeps them', async () => {
		const INITIAL = 'image/sub/1.5MB/0/test94_test3_7.jpg';
		plant(INITIAL, 'iii');
		plant(AV1, 'vvvvv');
		publish('test3_7');
		const plan = await planCopy('scratch', {
			qualities: () => QUALITIES,
			manifest: async () => ({
				entries: [{ path: INITIAL, size: 3, sha256: sha('iii') }],
				irregular: [],
				markers: ['test3_7'],
			}),
		});
		expect(plan.present).toBe(1);
		expect(plan.del).toEqual([]);
		expect(plan.put).toEqual([]);
	});

	test('review of RCZ-271: an unmounted quality folder is refused though an initial-path file and a stray file sit in its type folder', async () => {
		plant(IMG1, 'aaa');
		plant('av/catalog/404/test95_test3_7.mp4', 'ccc'); // an initial_media_path file
		plant('av/readme.txt', 'stray');
		mkdirSync(join(root, 'av/404'), { recursive: true }); // the bare mount point
		publish('test3_1');
		publish('test3_7');
		await expect(
			planCopy('scratch', {
				qualities: () => QUALITIES,
				manifest: async () => ({
					entries: [
						{ path: IMG1, size: 3, sha256: sha('aaa') },
						{ path: AV1, size: 5, sha256: sha('vvvvv') },
					],
					irregular: [],
					markers: ['test3_1'],
				}),
			}),
		).rejects.toMatchObject({
			code: 'media.not_configured',
			message: expect.stringContaining('the public quality folder av/404 holds no file here'),
		});
	});

	test('review 2 of RCZ-271: a quality folder emptied ON PURPOSE is not a vanished volume — its copies are deleted', async () => {
		plant(IMG1, 'aaa');
		// a section's own initial folder whose last record was DELETED: its file moved to deleted/
		plant('image/sub/1.5MB/0/deleted/test94_test3_9.jpg', 'ddd');
		// a section whose initial_media_path MOVED: the record's file is here, at the new path
		plant('image/new/1.5MB/0/test94_test3_2.jpg', 'bbb');
		publish('test3_1');
		publish('test3_2'); // test3_9 deleted: its marker withdrawn
		const plan = await planCopy('scratch', {
			qualities: () => QUALITIES,
			manifest: async () => ({
				entries: [
					{ path: IMG1, size: 3, sha256: sha('aaa') },
					{ path: 'image/sub/1.5MB/0/test94_test3_9.jpg', size: 3, sha256: sha('ddd') },
					{ path: 'image/old/1.5MB/0/test94_test3_2.jpg', size: 3, sha256: sha('bbb') },
				],
				irregular: [],
				markers: ['test3_1', 'test3_2'],
			}),
		});
		expect([...plan.del].sort()).toEqual([
			'image/old/1.5MB/0/test94_test3_2.jpg',
			'image/sub/1.5MB/0/test94_test3_9.jpg',
		]);
		expect(plan.put.map((p) => p.path)).toEqual(['image/new/1.5MB/0/test94_test3_2.jpg']);
	});

	test('review 3 of RCZ-271: an unmounted folder holding ONE still-published file among deleted ones is refused', async () => {
		plant(IMG1, 'aaa');
		mkdirSync(join(root, 'av/404'), { recursive: true }); // the bare mount point
		publish('test3_1'); // test3_9 deleted: its marker withdrawn
		await expect(
			planCopy('scratch', {
				qualities: () => QUALITIES,
				manifest: async () => ({
					entries: [
						{ path: IMG1, size: 3, sha256: sha('aaa') },
						{ path: 'av/404/test95_test3_9.mp4', size: 5, sha256: sha('zzzzz') },
						{ path: AV1, size: 5, sha256: sha('vvvvv') },
					],
					irregular: [],
					markers: ['test3_1'],
				}),
			}),
		).rejects.toMatchObject({
			code: 'media.not_configured',
			message: expect.stringContaining(
				`the public quality folder av/404 holds no file here while the host holds 2 under it, among them ${AV1}`,
			),
		});
	});

	test("review 3 of RCZ-271: another component's file of the same record never vouches for an unmounted folder", async () => {
		// the record's test94 image sits under its initial folder; its test99 image's volume is gone
		plant('image/sub/1.5MB/0/test94_test3_5.jpg', 'sss');
		mkdirSync(join(root, 'image/1.5MB'), { recursive: true });
		publish('test3_5');
		await expect(
			planCopy('scratch', {
				qualities: () => QUALITIES,
				manifest: async () => ({
					entries: [
						{ path: 'image/sub/1.5MB/0/test94_test3_5.jpg', size: 3, sha256: sha('sss') },
						{ path: 'image/1.5MB/0/test99_test3_5.jpg', size: 3, sha256: sha('ppp') },
					],
					irregular: [],
					markers: ['test3_5'],
				}),
			}),
		).rejects.toMatchObject({
			code: 'media.not_configured',
			message: expect.stringContaining(
				'the public quality folder image/1.5MB holds no file here while the host holds 1 under it, among them image/1.5MB/0/test99_test3_5.jpg',
			),
		});
	});

	test('review 3 of RCZ-271: the floor is linear in the host manifest — 4× the held paths of one empty folder cost ~4× the time, not 16×', async () => {
		/** Judge `count` held paths of an emptied folder; answers [paths judged, best ms of 3]. */
		const judge = async (count: number): Promise<[number, number]> => {
			const entries = new Map<string, { size: number; sha256: string }>();
			for (let index = 0; index < count; index++) {
				entries.set(`image/1.5MB/${Math.floor(index / 1000) * 1000}/test94_test3_${index}.jpg`, {
					size: 1,
					sha256: sha('x'),
				});
			}
			const agent: AgentManifestView = { entries, irregular: new Set(), markers: new Set() };
			let judged = 0;
			let best = Number.POSITIVE_INFINITY;
			for (let round = 0; round < 3; round++) {
				judged = 0;
				const started = performance.now();
				await refuseVanishedQualities('scratch', agent, new Map(), {
					qualities: QUALITIES,
					present: new Set(),
					stillPublished: async () => {
						judged++;
						return false; // every record unpublished: an emptied folder, never refused
					},
				});
				best = Math.min(best, performance.now() - started);
			}
			return [judged, best];
		};
		const [smallJudged, small] = await judge(25_000);
		const [largeJudged, large] = await judge(100_000);
		expect(smallJudged).toBe(25_000); // floor: every held path reached the judge
		expect(largeJudged).toBe(100_000);
		// a ratio, so a uniformly slow host never reds it: linear ≈ 4, the O(n²) rebuild ≈ 16
		expect(large / Math.max(small, 1)).toBeLessThan(8);
	}, 60_000);

	test('review 4 of RCZ-271: the floor stops at the FIRST vanished file — one probe, however many follow', async () => {
		const entries = new Map<string, { size: number; sha256: string }>([
			[AV1, { size: 5, sha256: sha('vvvvv') }],
			...[9, 10, 11].map(
				(id) => [`av/404/test95_test3_${id}.mp4`, { size: 5, sha256: sha('z') }] as const,
			),
		]);
		const agent: AgentManifestView = { entries, irregular: new Set(), markers: new Set() };
		const probed: string[] = [];
		await expect(
			refuseVanishedQualities('scratch', agent, new Map(), {
				qualities: QUALITIES,
				present: new Set(),
				stillPublished: async (relpath) => {
					probed.push(relpath);
					return relpath === AV1; // test3_1 still published; 9–11 deleted
				},
			}),
		).rejects.toMatchObject({ code: 'media.not_configured' });
		expect(probed).toEqual([AV1]);
	});

	test('review 2 of RCZ-271: an initial folder kept as a link in the type folder — its held copies are kept, never judged vanished', async () => {
		plant(IMG1, 'aaa');
		const volume = mkdtempSync(join(tmpdir(), 'dedalo_media_copy_gap_link_'));
		try {
			mkdirSync(join(volume, '404'), { recursive: true });
			writeFileSync(join(volume, '404', 'test95_test3_7.mp4'), 'ccc');
			mkdirSync(join(root, 'av/404'), { recursive: true }); // the plain quality: empty, never held
			symlinkSync(volume, join(root, 'av/catalog'));
			publish('test3_1');
			publish('test3_7');
			const plan = await planCopy('scratch', {
				qualities: () => QUALITIES,
				manifest: async () => ({
					entries: [
						{ path: IMG1, size: 3, sha256: sha('aaa') },
						{ path: 'av/catalog/404/test95_test3_7.mp4', size: 3, sha256: sha('ccc') },
					],
					irregular: [],
					markers: ['test3_1', 'test3_7'],
				}),
			});
			expect(plan.linked).toContain('av/catalog');
			expect(plan.del).toEqual([]);
			expect(plan.put).toEqual([]);
		} finally {
			rmSync(volume, { recursive: true, force: true });
		}
	});

	test('review of RCZ-271: a type folder kept as a link — its initial-path files are named (plan.linked), never put', async () => {
		plant(IMG1, 'aaa');
		const volume = mkdtempSync(join(tmpdir(), 'dedalo_media_copy_volume_'));
		try {
			mkdirSync(join(volume, '404'), { recursive: true });
			mkdirSync(join(volume, 'catalog/404'), { recursive: true });
			writeFileSync(join(volume, '404', 'test95_test3_1.mp4'), 'vvvvv');
			writeFileSync(join(volume, 'catalog/404', 'test95_test3_7.mp4'), 'ccc');
			symlinkSync(volume, join(root, 'av'));
			publish('test3_1');
			publish('test3_7');
			const plan = await planCopy('scratch', {
				qualities: () => QUALITIES,
				manifest: async () => ({ entries: [], irregular: [], markers: [] }),
			});
			expect(plan.put.map((p) => p.path)).toEqual([IMG1]);
			expect([...plan.linked].sort()).toEqual([AV1, 'av/catalog/404/test95_test3_7.mp4'].sort());
		} finally {
			rmSync(volume, { recursive: true, force: true });
		}
	});

	test('a master quality in the list is dropped, never walked', async () => {
		plant('image/original/0/test94_test3_1.tif');
		publish('test3_1');
		expect(await collect(desiredPublicFiles(['image/original', 'image/1.5MB']))).toEqual([]);
	});

	test('no surviving public quality is refused loudly, never an empty set', async () => {
		await expect(collect(desiredPublicFiles(['image/original']))).rejects.toMatchObject({
			code: 'publication_host.unconfigured',
		});
	});

	test('unpublishing removes the record from the next walk', async () => {
		plant(IMG1);
		publish('test3_1');
		expect((await collect(desiredPublicFiles(QUALITIES))).map((f) => f.path)).toEqual([IMG1]);
		unlinkSync(join(root, '.publication', 'pub', 'test3_1'));
		expect(await collect(desiredPublicFiles(QUALITIES))).toEqual([]);
	});
});

describe('sha cache — (path, size, mtime) → sha256 in <private>/media_copy', () => {
	test('a hit is keyed by size+mtime: a same-size rewrite at the same mtime is NOT rehashed, a new mtime is', async () => {
		const abs = plant(IMG1, 'aaaa');
		const cache = await openShaCache();
		expect(await cache.sha256(desired(IMG1, 'test3_1'))).toBe(sha('aaaa'));

		writeFileSync(abs, 'bbbb');
		utimesSync(abs, FIXED, FIXED);
		expect(await cache.sha256(desired(IMG1, 'test3_1'))).toBe(sha('aaaa')); // the hit proves no rehash
		expect(cache.stats).toMatchObject({ hits: 1, misses: 1 });

		const later = new Date(FIXED.getTime() + 5000);
		utimesSync(abs, later, later);
		expect(await cache.sha256(desired(IMG1, 'test3_1'))).toBe(sha('bbbb'));
	});

	test('persisted: a fresh cache reads the ndjson; corrupt and unsafe lines are skipped, not fatal', async () => {
		plant(IMG1, 'aaaa');
		await (await openShaCache()).sha256(desired(IMG1, 'test3_1'));
		appendFileSync(
			cacheFile(),
			`not json\n${JSON.stringify({ p: '../escape', s: 1, m: 1, h: 'a'.repeat(64) })}\n`,
		);

		const fresh = await openShaCache();
		expect(await fresh.sha256(desired(IMG1, 'test3_1'))).toBe(sha('aaaa'));
		expect(fresh.stats).toMatchObject({ hits: 1, misses: 0, skipped_lines: 2 });
	});

	test('modes: the state dir is 0700, the cache file 0600', async () => {
		const sub = join(stateDir, 'sub');
		overrideMediaCopyStateDirForTests(sub);
		plant(IMG1);
		await (await openShaCache()).sha256(desired(IMG1, 'test3_1'));
		expect(statSync(sub).mode & 0o777).toBe(0o700);
		expect(statSync(join(sub, 'sha_cache.ndjson')).mode & 0o777).toBe(0o600);
	});

	test('a file that is not what the walk saw (changed or gone) hashes to null and is never cached', async () => {
		const abs = plant(IMG1);
		const cache = await openShaCache();
		const seen = desired(IMG1, 'test3_1');
		expect(await cache.sha256({ ...seen, mtimeMs: seen.mtimeMs - 1000 })).toBeNull();
		unlinkSync(abs);
		expect(await cache.sha256(seen)).toBeNull();
		expect(cache.stats.unstable).toBe(2);
		expect(existsSync(cacheFile())).toBe(false);
	});

	test('compaction keeps one line per still-matching file and drops vanished ones', async () => {
		const a = plant(IMG1, 'a0');
		const b = plant(IMG2, 'b0');
		const cache = await openShaCache();
		await cache.sha256(desired(IMG2, 'test3_2'));
		for (let round = 1; round <= 4; round++) {
			const when = new Date(FIXED.getTime() + round * 1000);
			utimesSync(a, when, when);
			await cache.sha256(desired(IMG1, 'test3_1'));
		}
		unlinkSync(b);
		expect(readFileSync(cacheFile(), 'utf8').trim().split('\n')).toHaveLength(5);
		expect(await cache.maybeCompact()).toBe(false); // far under the slack: no rewrite

		expect(await cache.compact()).toBe(1);
		const lines = readFileSync(cacheFile(), 'utf8').trim().split('\n');
		expect(lines).toHaveLength(1);
		expect(JSON.parse(lines[0] as string).p).toBe(IMG1);
		expect(statSync(cacheFile()).mode & 0o777).toBe(0o600);
	});

	test('RCX-203: concurrent compactions (two planners, one state dir) never share a temp: none fails, the file stays whole, no temp is left', async () => {
		const files = Array.from({ length: 120 }, (_, i) => `image/1.5MB/0/test94_test3_${i + 1}.jpg`);
		for (const rel of files) plant(rel, `bytes-${rel}`);
		const first = await openShaCache();
		for (const [i, rel] of files.entries()) await first.sha256(desired(rel, `test3_${i + 1}`));
		const second = await openShaCache(); // another host's planner on the same file
		const third = await openShaCache();

		const outcomes = await Promise.allSettled([
			first.compact(),
			second.compact(),
			third.compact(),
			first.compact(),
		]);
		expect(outcomes.filter((outcome) => outcome.status === 'rejected')).toEqual([]);
		const kept = outcomes.map((outcome) => (outcome.status === 'fulfilled' ? outcome.value : -1));
		expect(kept).toContain(files.length); // at least one compaction ran …
		for (const value of kept) expect(value === null || value === files.length).toBe(true); // … the others skipped

		const lines = readFileSync(cacheFile(), 'utf8').trim().split('\n');
		expect(new Set(lines.map((line) => JSON.parse(line).p))).toEqual(new Set(files));
		expect(lines).toHaveLength(files.length);
		expect(
			readdirSync(stateDir)
				.filter((name) => name.includes('.tmp'))
				.sort(),
		).toEqual([]);
	});

	test('RCX-203: a compaction sweeps the temp a crashed one left, and re-reads lines another planner appended', async () => {
		plant(IMG1, 'one');
		plant(IMG2, 'two');
		const mine = await openShaCache();
		await mine.sha256(desired(IMG1, 'test3_1'));
		const other = await openShaCache();
		await other.sha256(desired(IMG2, 'test3_2')); // appended after `mine` loaded the file
		writeFileSync(`${cacheFile()}.tmp-crashed1`, 'half a compaction');

		expect(await mine.compact()).toBe(2);
		const paths = readFileSync(cacheFile(), 'utf8')
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line).p);
		expect(paths.sort()).toEqual([IMG1, IMG2].sort());
		expect(existsSync(`${cacheFile()}.tmp-crashed1`)).toBe(false);
	});
});

describe('diffCopyPlan — the pure planner', () => {
	const f = (n: number, size = 3): DesiredFile => ({
		path: `image/1.5MB/0/a_test3_${n}.jpg`,
		key: `test3_${n}`,
		size,
		mtimeMs: 1,
	});

	test('missing/size-different → put unhashed; equal sha → present; other sha → put; unstable → deferred', async () => {
		const agent: AgentManifestView = {
			entries: new Map([
				[f(2).path, { size: 4, sha256: sha('x') }],
				[f(3).path, { size: 3, sha256: sha('h3') }],
				[f(4).path, { size: 3, sha256: sha('old') }],
				[f(5).path, { size: 3, sha256: sha('x') }],
			]),
			irregular: new Set(),
			markers: new Set(['test3_1', 'test3_2', 'test3_3', 'test3_4', 'test3_5']),
		};
		const local = new Map<string, string | null>([
			[f(3).path, sha('h3')],
			[f(4).path, sha('new')],
			[f(5).path, null],
		]);
		const hashed: string[] = [];
		const plan = await diffCopyPlan([f(1), f(2), f(3), f(4), f(5)], agent, async (file) => {
			hashed.push(file.path);
			return local.get(file.path) ?? null;
		});

		expect(plan.put.map((p) => p.path)).toEqual([f(1).path, f(2).path, f(4).path]);
		expect(plan.present).toBe(1);
		expect(plan.deferred).toEqual([f(5).path]);
		expect(plan.desired).toBe(5);
		expect(plan.del).toEqual([]);
		expect(plan.mark).toEqual([]);
		expect(hashed).toEqual([f(3).path, f(4).path, f(5).path]);
	});

	test('agent files outside the desired set are deleted; markers are withdrawn BEFORE granted', async () => {
		const agent: AgentManifestView = {
			entries: new Map([
				[f(1).path, { size: 3, sha256: sha('one') }],
				['image/1.5MB/0/a_test3_9.jpg', { size: 3, sha256: sha('nine') }],
				['av/404/stale_test3_1.mp4', { size: 9, sha256: sha('stale') }],
			]),
			irregular: new Set(),
			markers: new Set(['test3_9', 'test3_7']),
		};
		const plan = await diffCopyPlan([f(1)], agent, async () => sha('one'));

		expect(plan.del).toEqual(['av/404/stale_test3_1.mp4', 'image/1.5MB/0/a_test3_9.jpg']);
		expect(plan.mark).toEqual([
			{ key: 'test3_7', published: false },
			{ key: 'test3_9', published: false },
			{ key: 'test3_1', published: true },
		]);
		expect(plan.present).toBe(1);
	});

	test('every irregular agent path is deleted as drift; a desired path held irregularly is deferred, never put over it', async () => {
		const agent: AgentManifestView = {
			entries: new Map([[f(1).path, { size: 3, sha256: sha('one') }]]),
			irregular: new Set([f(2).path, 'image/.DS_Store', 'image/1.5MB/0/link_test3_1.jpg']),
			markers: new Set(['test3_1', 'test3_2']),
		};
		const hashed: string[] = [];
		const plan = await diffCopyPlan([f(1), f(2)], agent, async (file) => {
			hashed.push(file.path);
			return sha('one');
		});

		expect(plan.del).toEqual([
			'image/.DS_Store',
			'image/1.5MB/0/a_test3_2.jpg',
			'image/1.5MB/0/link_test3_1.jpg',
		]);
		expect(plan.put).toEqual([]);
		expect(plan.deferred).toEqual([f(2).path]);
		expect(plan.present).toBe(1);
		expect(plan.mark).toEqual([]);
		expect(hashed).toEqual([f(1).path]);
	});

	test('toManifestView refuses unsafe paths, bad digests, duplicates and non-marker keys', () => {
		const ok = { path: IMG1, size: 1, sha256: sha('x') };
		const none = { entries: [], irregular: [], markers: [] };
		const bad: MediaManifest[] = [
			{ ...none, entries: [{ ...ok, path: '../etc/passwd' }] },
			{ ...none, entries: [{ ...ok, path: '/abs.jpg' }] },
			{ ...none, entries: [{ ...ok, path: 'a//b.jpg' }] },
			{ ...none, entries: [{ ...ok, path: 'image/1.5MB/0/x\u0001_test3_1.jpg' }] },
			{ ...none, entries: [{ ...ok, path: `image/${'x'.repeat(1100)}_test3_1.jpg` }] },
			{ ...none, entries: [{ ...ok, path: '.publication/pub/test3_1' }] },
			{ ...none, entries: [{ ...ok, sha256: 'nothex' }] },
			{ ...none, entries: [{ ...ok, size: -1 }] },
			{ ...none, entries: [ok, ok] },
			{ ...none, markers: ['a/../b_1'] },
			{ ...none, markers: ['a_b_1'] },
			{ ...none, irregular: ['../x'] },
			{ ...none, irregular: ['image/a', 'image/a'] },
			{ ...none, irregular: ['.dedalo_host_agent_instance'] },
			{ ...none, irregular: ['.publication/copy/x'] },
			{ ...none, entries: [ok], irregular: [IMG1] },
		];
		for (const raw of bad) {
			expect(
				codeOf(() => toManifestView(raw)),
				JSON.stringify(raw),
			).toBe('publication_host.failed');
		}
		const view = toManifestView({
			entries: [ok],
			irregular: ['image/.DS_Store', 'image/1.5MB/0/link_test3_9.jpg'],
			markers: ['test3_1'],
		});
		expect(view.entries.get(IMG1)).toEqual({ size: 1, sha256: sha('x') });
		expect([...view.markers]).toEqual(['test3_1']);
		expect([...view.irregular].sort()).toEqual([
			'image/.DS_Store',
			'image/1.5MB/0/link_test3_9.jpg',
		]);
	});
});

describe('ONE relpath grammar: what the planner sends is what the door takes (and the agent)', () => {
	test('a C1-named (mojibake) irregular path is planned for deletion AND passes the door; a C0 path aborts the plan', async () => {
		const c1 = 'image/1.5MB/0/x\u0085y_test3_1.jpg';
		const view = toManifestView({ entries: [], irregular: [c1], markers: [] });
		const plan = await diffCopyPlan([], view, async () => null);
		expect(plan.del).toEqual([c1]);
		expect(plan.del.every(isAgentMediaRelpath)).toBe(true);
		const c0 = 'image/1.5MB/0/x\u0001y_test3_1.jpg';
		expect(isAgentMediaRelpath(c0)).toBe(false);
		expect(codeOf(() => toManifestView({ entries: [], irregular: [c0], markers: [] }))).toBe(
			'publication_host.failed',
		);
	});

	test('the planner classifies a C1-named public file (the door then takes it), never a C0 one', () => {
		const quality = 'image/1.5MB';
		expect(publicFileKey(`${quality}/0/x\u0085y_test3_1.jpg`, [quality])).toBe('test3_1');
		expect(publicFileKey(`${quality}/0/x\u0001y_test3_1.jpg`, [quality])).toBeNull();
	});
});

describe('planCopy — desired set × injected agent manifest × sha cache', () => {
	test('a newly published file is put, an unpublished record is withdrawn and deleted, hashes are cached', async () => {
		plant(IMG1, 'aaa');
		plant(IMG2); // test3_2: on the agent from an earlier publish, now unpublished
		publish('test3_1');
		const qualities = () => QUALITIES;

		const first = await planCopy('scratch', {
			qualities,
			manifest: async () => ({
				entries: [{ path: IMG2, size: 7, sha256: sha('payload') }],
				irregular: [],
				markers: ['test3_2'],
			}),
		});
		expect(first.put.map((p) => p.path)).toEqual([IMG1]);
		expect(first.del).toEqual([IMG2]);
		expect(first.mark).toEqual([
			{ key: 'test3_2', published: false },
			{ key: 'test3_1', published: true },
		]);
		expect(existsSync(cacheFile())).toBe(false); // nothing needed hashing

		const second = await planCopy('scratch', {
			qualities,
			manifest: async () => ({
				entries: [{ path: IMG1, size: 3, sha256: sha('aaa') }],
				irregular: [],
				markers: ['test3_1'],
			}),
		});
		expect(second).toMatchObject({
			put: [],
			del: [],
			mark: [],
			deferred: [],
			desired: 1,
			present: 1,
		});
		expect(readFileSync(cacheFile(), 'utf8').trim().split('\n')).toHaveLength(1);
	});

	test('a quality folder kept as a link: its files are named (plan.linked), never put, never hashed, never deleted', async () => {
		plant(IMG1, 'aaa');
		const volume = mkdtempSync(join(tmpdir(), 'dedalo_media_copy_volume_'));
		try {
			mkdirSync(join(volume, '404'), { recursive: true });
			writeFileSync(join(volume, '404', 'test95_test3_1.mp4'), 'vvvvv');
			mkdirSync(join(root, 'av'), { recursive: true });
			symlinkSync(join(volume, '404'), join(root, 'av/404'));
			publish('test3_1');
			const plan = await planCopy('scratch', {
				qualities: () => QUALITIES,
				manifest: async () => ({
					entries: [{ path: AV1, size: 5, sha256: sha('old') }],
					irregular: [],
					markers: ['test3_1'],
				}),
			});
			expect(plan.put.map((p) => p.path)).toEqual([IMG1]);
			expect(plan.linked).toEqual([AV1]);
			expect(plan.del).toEqual([]);
			expect(plan.mark).toEqual([]);
			expect(existsSync(cacheFile())).toBe(false);
		} finally {
			rmSync(volume, { recursive: true, force: true });
		}
	});

	test('RCZ-195: a link BELOW a quality folder (a bucket on another volume) is named, its held copies kept, its keys kept — also when the link is broken', async () => {
		const DEEP = 'av/404/1000';
		const HELD = `${DEEP}/test95_test3_2.mp4`;
		plant(IMG1, 'aaa');
		const volume = mkdtempSync(join(tmpdir(), 'dedalo_media_copy_volume_'));
		try {
			mkdirSync(join(root, 'av/404'), { recursive: true });
			writeFileSync(join(volume, 'test95_test3_2.mp4'), 'vvvvv');
			symlinkSync(volume, join(root, DEEP)); // av/404 holds ONLY the link
			publish('test3_1');
			publish('test3_2');
			const deps = {
				qualities: () => QUALITIES,
				manifest: async () => ({
					entries: [
						{ path: IMG1, size: 3, sha256: sha('aaa') },
						{ path: HELD, size: 5, sha256: sha('vvvvv') },
					],
					irregular: [],
					markers: ['test3_1', 'test3_2'],
				}),
			};
			const plan = await planCopy('scratch', deps); // a link-only quality is not "unmounted"
			expect(plan.linked).toEqual([DEEP]); // named: the round settles linked_quality
			expect(plan.del).toEqual([]); // the held copy is never deleted
			expect(plan.mark).toEqual([]); // its key is never withdrawn
			expect(plan.put).toEqual([]); // floor: IMG1 is already held
			expect(plan.present).toBe(1);

			// the volume unmounted: the link is broken — still named, still kept
			rmSync(volume, { recursive: true, force: true });
			const broken = await planCopy('scratch', deps);
			expect(broken.linked).toEqual([DEEP]);
			expect(broken.del).toEqual([]);
			expect(broken.mark).toEqual([]);

			// the record unpublished: its key is withdrawn AND its bytes leave the host (RDA-404),
			// with the link broken: the decision reads pub/, never the volume
			unlinkSync(join(root, '.publication', 'pub', 'test3_2'));
			const unpublished = await planCopy('scratch', deps);
			expect(unpublished.mark).toEqual([{ key: 'test3_2', published: false }]);
			expect(unpublished.del).toEqual([HELD]);
		} finally {
			rmSync(volume, { recursive: true, force: true });
		}
	});

	test('RDA-554: one held file the engine cannot read never fails the plan: it is put on the list, the others are planned', async () => {
		plant(IMG1, 'aaa');
		plant(IMG2, 'bbb');
		chmodSync(join(root, IMG1), 0o000);
		publish('test3_1');
		publish('test3_2');
		try {
			const plan = await planCopy('scratch', {
				qualities: () => QUALITIES,
				manifest: async () => ({
					entries: [{ path: IMG1, size: 3, sha256: sha('aaa') }],
					irregular: [],
					markers: ['test3_1', 'test3_2'],
				}),
			});
			expect(plan.put.map((file) => file.path)).toEqual([IMG1, IMG2]);
			expect(plan.del).toEqual([]);
		} finally {
			chmodSync(join(root, IMG1), 0o644);
		}
	});

	test('RCY-096: an EMPTY media root (an unmounted volume) is refused, never "nothing is public" — no withdrawal, no deletion planned', async () => {
		const agentHolds = async () => ({
			entries: [{ path: IMG1, size: 3, sha256: sha('aaa') }],
			irregular: [],
			markers: ['test3_1'],
		});
		await expect(
			planCopy('scratch', { qualities: () => QUALITIES, manifest: agentHolds }),
		).rejects.toMatchObject({
			code: 'media.not_configured',
			message: expect.stringContaining('is absent while the host holds'),
		});
	});

	test('RCY-096: a public quality folder with NO local file while the host holds files under it is refused (a dropped av/ volume)', async () => {
		plant(IMG1, 'aaa');
		publish('test3_1');
		await expect(
			planCopy('scratch', {
				qualities: () => QUALITIES,
				manifest: async () => ({
					entries: [
						{ path: IMG1, size: 3, sha256: sha('aaa') },
						{ path: AV1, size: 5, sha256: sha('vvvvv') },
					],
					irregular: [],
					markers: ['test3_1'],
				}),
			}),
		).rejects.toMatchObject({
			code: 'media.not_configured',
			message: expect.stringContaining('the public quality folder av/404 holds no file here'),
		});
	});

	test('RCY-096: no false refusal — a record whose files left a populated quality is still deleted; a fresh install (no pub/, nothing held) plans nothing', async () => {
		plant(IMG1, 'aaa');
		plant('av/404/test95_test3_7.mp4', 'other'); // the av folder is mounted: it holds a file
		publish('test3_1');
		const plan = await planCopy('scratch', {
			qualities: () => QUALITIES,
			manifest: async () => ({
				entries: [
					{ path: IMG1, size: 3, sha256: sha('aaa') },
					{ path: AV1, size: 5, sha256: sha('vvvvv') },
				],
				irregular: [],
				markers: ['test3_1'],
			}),
		});
		expect(plan.del).toEqual([AV1]);

		rmSync(join(root, '.publication'), { recursive: true, force: true });
		const fresh = await planCopy('scratch', {
			qualities: () => QUALITIES,
			manifest: async () => ({ entries: [], irregular: [], markers: [] }),
		});
		expect(fresh).toMatchObject({ put: [], del: [], mark: [] });
	});

	test('RCY-096 SHARE FLOOR: a PARTLY vanished tree (one sub-folder on a dropped volume) passes the structural floors but a plan deleting more than DEDALO_MEDIA_COPY_MAX_DELETE_SHARE of the held files of STILL-PUBLISHED records is refused — through the configured key (default 0.5)', async () => {
		expect(config.media.copyMaxDeleteShare).toBe(0.5); // the suite sets no value: the catalog default
		const held: MediaManifest['entries'] = [];
		for (let id = 1; id <= 300; id++) {
			const rel = `image/1.5MB/${id <= 100 ? 0 : 1}/test94_test3_${id}.jpg`;
			held.push({ path: rel, size: 7, sha256: sha('payload') });
			// only sub-folder 0 is here: sub-folder 1 is on the volume that dropped, while
			// every record is still published (the marker store is not on that volume)
			if (id <= 100) plant(rel);
			publish(`test3_${id}`);
		}
		plant('av/404/test95_test3_900.mp4', 'other'); // av/404 is mounted
		const manifest = async () => ({
			entries: held,
			irregular: [],
			markers: held.slice(0, 100).map((_, i) => `test3_${i + 1}`),
		});
		await expect(
			planCopy('scratch', { qualities: () => QUALITIES, manifest }),
		).rejects.toMatchObject({
			code: 'media.not_configured',
			message: expect.stringContaining(
				'whose records are still published here (their files are missing)',
			),
		});
		// the operator's deliberate mass removal: the key raised to 1 lets the same plan through
		const through = await planCopy('scratch', {
			qualities: () => QUALITIES,
			manifest,
			maxDeleteShare: () => 1,
		});
		expect(through.del).toHaveLength(200);
	});

	test('RCY-096 SHARE FLOOR (review): a deliberate MASS UNPUBLISH is not a vanished tree — 200 of 300 held files whose records lost their pub/ marker are deleted under the default share', async () => {
		const held: MediaManifest['entries'] = [];
		for (let id = 1; id <= 300; id++) {
			const rel = `image/1.5MB/0/test94_test3_${id}.jpg`;
			held.push({ path: rel, size: 7, sha256: sha('payload') });
			plant(rel); // an unpublished record keeps its local files
			if (id <= 100) publish(`test3_${id}`);
		}
		const plan = await planCopy('scratch', {
			qualities: () => QUALITIES,
			manifest: async () => ({ entries: held, irregular: [], markers: [] }),
		});
		expect(plan.del).toHaveLength(200);
	});

	test('RCY-096 SHARE FLOOR boundaries: at the share passes, past it refuses; under MEDIA_COPY_DELETE_SHARE_MIN_FILES never refuses; irregular drift and unpublished records are not counted', async () => {
		const view = (files: number, irregular: string[] = []): AgentManifestView => ({
			entries: new Map(
				Array.from({ length: files }, (_, i) => [
					`image/1.5MB/0/test94_test3_${i}.jpg`,
					{ size: 1, sha256: '' },
				]),
			),
			irregular: new Set(irregular),
			markers: new Set(),
		});
		const del = (n: number, extra: string[] = []) => ({
			del: [
				...Array.from({ length: n }, (_, i) => `image/1.5MB/0/test94_test3_${i}.jpg`),
				...extra,
			],
		});
		const published = async () => true;
		const code = async (
			files: AgentManifestView,
			plan: { del: string[] },
			share: number,
			stillPublished: (relpath: string) => Promise<boolean> = published,
		) => {
			try {
				await refuseMassDeletion('h', files, plan, share, stillPublished);
			} catch (error) {
				return (error as { code?: string }).code;
			}
			return undefined;
		};
		expect(await code(view(400), del(200), 0.5)).toBeUndefined();
		expect(await code(view(400), del(201), 0.5)).toBe('media.not_configured');
		// a plan that could not cross the floor even if every deletion counted probes nothing
		let probes = 0;
		const counting = async () => {
			probes++;
			return true;
		};
		expect(await code(view(400), del(200), 0.5, counting)).toBeUndefined();
		expect(await code(view(400), del(99), 0, counting)).toBeUndefined();
		expect(probes).toBe(0);
		const min = MEDIA_COPY_DELETE_SHARE_MIN_FILES;
		expect(await code(view(min), del(min - 1), 0)).toBeUndefined();
		expect(await code(view(min), del(min), 0)).toBe('media.not_configured');
		const junk = Array.from({ length: 500 }, (_, i) => `.junk_${i}`);
		expect(await code(view(400, junk), del(100, junk), 0.5)).toBeUndefined();
		expect(await code(view(0), del(0, junk), 0)).toBeUndefined();
		expect(await code(view(400), del(400), 1)).toBeUndefined();
		// the same 400 deletions of UNPUBLISHED records (no pub/ marker): never counted
		expect(await code(view(400), del(400), 0, async () => false)).toBeUndefined();
		// only the still-published ones count: 201 of 400 past 0.5
		const first201 = async (relpath: string) => Number(/_(\d+)\.jpg$/.exec(relpath)?.[1]) < 201;
		expect(await code(view(400), del(400), 0.5, first201)).toBe('media.not_configured');
	});

	test('RCY-096 SHARE FLOOR catalog: the key is declared, defaulted to 0.5 and clamped to 0..1', () => {
		const entry = CONFIG_CATALOG.DEDALO_MEDIA_COPY_MAX_DELETE_SHARE;
		expect(entry).toMatchObject({ type: 'number', default: 0.5, clamp: { min: 0, max: 1 } });
	});

	test('a malformed agent manifest aborts the plan', async () => {
		await expect(
			planCopy('scratch', {
				qualities: () => QUALITIES,
				manifest: async () => ({ entries: [], irregular: [], markers: ['a/../b_1'] }),
			}),
		).rejects.toMatchObject({ code: 'publication_host.failed' });
	});
});

describe('state dir: censused, and the seam refuses a real path', () => {
	test('the census resolves the same <private>/media_copy the module uses', () => {
		overrideMediaCopyStateDirForTests(null);
		const entry = RUNTIME_PATH_CENSUS.find((e) => e.id === 'media_copy_state_dir');
		expect(entry?.resolve()).toBe(mediaCopyStateDir());
	});

	test('overrideMediaCopyStateDirForTests refuses a non-temp path', () => {
		expect(codeOf(() => overrideMediaCopyStateDirForTests('/srv/dedalo/private/media_copy'))).toBe(
			'internal.invariant',
		);
	});
});

describe('no synchronous fs call (the module joins the server reachable set in Task 9)', () => {
	test('media_copy.ts calls no *Sync function — the sync_io ledgers are shrink-only', () => {
		const source = stripComments(
			readFileSync(join(REPO_ROOT, 'src/diffusion/targets/mediastore/media_copy.ts'), 'utf8'),
		);
		expect(source.length).toBeGreaterThan(1000); // anti-vacuity: the module was read
		expect(source.match(/\b[A-Za-z]+Sync\s*\(/g) ?? []).toEqual([]);
	});
});

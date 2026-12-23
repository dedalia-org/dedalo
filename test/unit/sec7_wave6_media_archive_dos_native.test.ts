/**
 * SEC7 Wave 6 regression gate — media, archive, nginx, harvest, and import DoS/confinement fixes.
 * Covers: SEC7-012, SEC7-014, SEC7-015, SEC7-017, SEC7-031, SEC7-033..SEC7-039.
 */
import { describe, expect, test } from 'bun:test';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archiveFilePath } from '../../src/core/archive/manifest.ts';
import {
	acquireTurn,
	clearPacingForTests,
	__test as pacingTest,
	trackedOrigins,
} from '../../src/core/harvest/pacing.ts';
import {
	clearRobotsCache,
	robotsPolicyFor,
	__test as robotsTest,
} from '../../src/core/harvest/robots.ts';
import { ConverterAdmission } from '../../src/core/media/engine/admission.ts';
import { buildRsvgArgv, __test as svgTest } from '../../src/core/media/engine/svg.ts';
import { runAsBackgroundJob, runWithJobSignal } from '../../src/core/media/job_scope.ts';
import { __test as jobsTest, MediaJobManager } from '../../src/core/media/jobs.ts';
import { assertInsideMediaRoot } from '../../src/core/media/path.ts';
import { linkedQualityFolders } from '../../src/core/media/type_folders.ts';
import {
	MAX_BATCH_PDF_BYTES,
	MAX_BATCH_PDFS,
} from '../../tools/tool_bibliography_acquisition/server/index.ts';
import { parseMediaFileName } from '../../tools/tool_export/server/writers/media_zip.ts';
import {
	CSV_WORKER_TIMEOUT_MS,
	MAX_CSV_IMPORT_FILES,
	MAX_CSV_WORKERS_GLOBAL,
	MAX_CSV_WORKERS_PER_USER,
} from '../../tools/tool_import_dedalo_csv/server/index.ts';

describe('SEC7-012 — archive and media-root symlink confinement', () => {
	test('archiveFilePath refuses a symlink escaping the archive root', () => {
		const base = mkdtempSync(join(tmpdir(), 'sec7_w6_arc_'));
		const archiveDir = join(base, 'archive');
		const outside = join(base, 'outside.txt');
		mkdirSync(join(archiveDir, 'media'), { recursive: true });
		writeFileSync(outside, 'secret');
		symlinkSync(outside, join(archiveDir, 'media', 'escape.jpg'));
		try {
			expect(() => archiveFilePath(archiveDir, 'media/escape.jpg')).toThrow(/symlink/i);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	test('assertInsideMediaRoot refuses a symlinked directory escaping the media root', () => {
		const base = mkdtempSync(join(tmpdir(), 'sec7_w6_media_'));
		const mediaRoot = join(base, 'media');
		const outside = join(base, 'outside_dir');
		mkdirSync(mediaRoot, { recursive: true });
		writeFileSync(join(mediaRoot, '.dedalo_test_media'), 'test');
		mkdirSync(outside, { recursive: true });
		symlinkSync(outside, join(mediaRoot, 'linked'));
		try {
			expect(() => assertInsideMediaRoot(join(mediaRoot, 'linked', 'x.jpg'), mediaRoot)).toThrow(
				expect.objectContaining({ code: 'media.invalid_path' }),
			);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	test('RDA-276: a linked TYPE folder is followed; a link below it that leaves it is refused', () => {
		const base = mkdtempSync(join(tmpdir(), 'sec7_w6_typelink_'));
		const mediaRoot = join(base, 'media');
		const disk = join(base, 'disk');
		mkdirSync(join(mediaRoot, 'av'), { recursive: true });
		mkdirSync(join(disk, 'original'), { recursive: true });
		mkdirSync(join(base, 'elsewhere'));
		writeFileSync(join(mediaRoot, '.dedalo_test_media'), 'test');
		symlinkSync(disk, join(mediaRoot, 'image'));
		symlinkSync(join(base, 'elsewhere'), join(disk, '1.5MB'));
		symlinkSync(join(base, 'elsewhere'), join(mediaRoot, 'av', 'original'));
		const judge = (...parts: string[]) => {
			const path = join(mediaRoot, ...parts);
			try {
				return assertInsideMediaRoot(path, mediaRoot) === path;
			} catch {
				return false;
			}
		};
		try {
			expect(judge('image')).toBe(true);
			expect(judge('image', 'original', '0', 'x.jpg')).toBe(true);
			expect(judge('image', '1.5MB', 'x.jpg')).toBe(false);
			expect(judge('av', 'original', 'x.mp4')).toBe(false);
			expect(judge('av', '404', 'x.mp4')).toBe(true);
			// the boot names exactly the folders the path law refuses
			expect(linkedQualityFolders(mediaRoot).map((entry) => entry.path)).toEqual([
				join(mediaRoot, 'av', 'original'),
				join(mediaRoot, 'image', '1.5MB'),
			]);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	test('restore.ts copyMedia uses O_NOFOLLOW and fstat regular-file checks', () => {
		const src = readFileSync('src/core/archive/restore.ts', 'utf8');
		expect(src).toContain('O_NOFOLLOW');
		expect(src).toContain('assertInsideMediaRoot(target, mediaRoot)');
		expect(src).toContain('!st.isFile()');
	});
});

describe('SEC7-014 — nginx multipart rate-limit & method restriction', () => {
	test('deploy/nginx.conf restricts __dedalo_upload rewrite to POST multipart; each door has its own zone', () => {
		const conf = readFileSync('deploy/nginx.conf', 'utf8');
		expect(conf).toContain('set $dedalo_upload_route "${request_method}:${http_content_type}";');
		expect(conf).toContain('if ($dedalo_upload_route ~ "^POST:multipart/form-data")');
		expect(conf).toContain('limit_req zone=dedalo_api burst=40 nodelay;');
		// owner 2026-12-22: the upload door counts in the upload zone ALONE, with room for the
		// client's 50 concurrent chunks (nginx_site_policy_tripwire (a2), proxy_body_limits (c))
		expect(conf).toContain('limit_req zone=dedalo_upload burst=100 nodelay;');
	});
});

describe('SEC7-015 & SEC7-031 — converter admission queue, abort, subprocess cleanup, and SVG bounds', () => {
	test('buildRsvgArgv emits bounded aspect-ratio dimensions <= 1024', () => {
		expect(svgTest.MAX_SVG_RASTER_DIM).toBe(1024);
		expect(svgTest.MAX_SVG_INPUT_BYTES).toBe(32 * 1024 * 1024);
		expect(svgTest.RSVG_TIMEOUT_MS).toBe(60_000);
		const argv = buildRsvgArgv('/in.svg', '/out.png', 150);
		expect(argv).toContain('--keep-aspect-ratio');
		expect(argv).toContain('-w');
		expect(argv).toContain('1024');
		expect(argv).toContain('-h');
	});

	test('ConverterAdmission bounds queue depth and drops aborted waiters without executing work', async () => {
		const pool = new ConverterAdmission(1, 5, 'TEST_KEYS', 2);
		let releaseHolder!: () => void;
		const holderReady = new Promise<void>((resolve) => {
			releaseHolder = resolve;
		});
		const holder = pool.run('hold', async () => {
			await holderReady;
		});
		const ac = new AbortController();
		let abortedRan = false;
		const abortedWaiter = pool.run(
			'abort-me',
			async () => {
				abortedRan = true;
			},
			ac.signal,
		);
		let keptRan = false;
		const keptWaiter = pool.run('keep-me', async () => {
			keptRan = true;
		});
		// 3rd waiter overflows maxQueued=2.
		await expect(pool.run('overflow', async () => {})).rejects.toMatchObject({
			code: 'rate.limited',
		});
		ac.abort(new Error('client gone'));
		await expect(abortedWaiter).rejects.toThrow(/client gone/);
		releaseHolder();
		await Promise.all([holder, keptWaiter]);
		expect(abortedRan).toBe(false);
		expect(keptRan).toBe(true);
		expect(pool.queued).toBe(0);
		expect(pool.active).toBe(0);
	});

	test('spawn.ts kills active children on finally and shutdownGracefully calls killActiveMediaSubprocesses', () => {
		const spawnSrc = readFileSync('src/core/media/engine/spawn.ts', 'utf8');
		const serverSrc = readFileSync('src/server.ts', 'utf8');
		expect(spawnSrc).toContain('killActiveMediaSubprocesses');
		expect(spawnSrc).toContain('child.kill(9)');
		expect(serverSrc).toContain('killActiveMediaSubprocesses()');
	});
});

describe('SEC7-017 — bibliography PDF batch caps, robots in-flight abort/cap, pacing cap/coalescing', () => {
	test('bibliography batch budgets are bounded and non-OJS PDF URLs are rejected', () => {
		expect(MAX_BATCH_PDFS).toBe(50);
		expect(MAX_BATCH_PDF_BYTES).toBe(200 * 1024 * 1024);
		const src = readFileSync('tools/tool_bibliography_acquisition/server/index.ts', 'utf8');
		expect(src).toContain('isOjsArticlePdfUrl');
		expect(src).toContain('MAX_BATCH_PDFS');
		expect(src).toContain('MAX_BATCH_PDF_BYTES');
	});

	test('robotsPolicyFor aborts when last waiter leaves and caps distinct in-flight origins', async () => {
		clearRobotsCache();
		let abortedCount = 0;
		const never = (req: { url: URL; headers: Headers; signal?: AbortSignal }) =>
			new Promise<never>((_resolve, reject) => {
				const onAbort = () => {
					abortedCount += 1;
					reject(new Error('aborted'));
				};
				if (req.signal?.aborted) onAbort();
				else req.signal?.addEventListener('abort', onAbort, { once: true });
			});
		const ac = new AbortController();
		const p = runWithJobSignal(ac.signal, () =>
			robotsPolicyFor(new URL('https://sec7w6-abort.example/a'), Date.now(), {
				pinned: {
					lookup: async () => [{ address: '93.184.216.34', family: 4 }],
					fetch: (_url, init) =>
						never({
							url: new URL('https://sec7w6-abort.example/robots.txt'),
							headers: new Headers(),
							signal: init.signal ?? undefined,
						}),
				},
			}),
		);
		expect(robotsTest.inFlightRobotsCount()).toBe(1);
		await new Promise((r) => setTimeout(r, 10));
		ac.abort();
		await expect(p).rejects.toThrow();
		await new Promise((r) => setTimeout(r, 20));
		expect(robotsTest.inFlightRobotsCount()).toBe(0);
		expect(abortedCount).toBe(1);
		expect(robotsTest.ROBOTS_MAX_INFLIGHT).toBe(64);
		clearRobotsCache();
	});

	test('pacing coalesces drain timers per origin and caps tracked origins', async () => {
		clearPacingForTests();
		let timers = 0;
		const now = () => 1_000;
		const deps = {
			now,
			sleep: async () => {},
			setTimer: () => {
				timers += 1;
			},
		};
		await runAsBackgroundJob(new AbortController().signal, async () => {
			for (let i = 0; i < 5; i += 1) {
				const done = await acquireTurn('https://coalesce.example', 60_000, deps);
				done(60_000);
			}
		});
		expect(timers).toBe(1);

		for (let i = 0; i < pacingTest.MAX_TRACKED_ORIGINS + 25; i += 1) {
			const done = await acquireTurn(`https://o-${i}.example`, 0, deps);
			done(0);
		}
		expect(trackedOrigins()).toBeLessThanOrEqual(pacingTest.MAX_TRACKED_ORIGINS);
		clearPacingForTests();
	});
});

describe('SEC7-033, SEC7-034, SEC7-035, SEC7-036, SEC7-037, SEC7-038, SEC7-039', () => {
	test('file_date.ts uses -ping and representative sceneToken selection', () => {
		const src = readFileSync('src/core/media/file_date.ts', 'utf8');
		expect(src).toContain("'-ping'");
		expect(src).toContain("sceneToken(filePath, 'representative')");
	});

	test('upload.ts and dd_utils_api.ts use async yielding staging sweeps', () => {
		const uploadSrc = readFileSync('src/core/media/ingest/upload.ts', 'utf8');
		const utilsSrc = readFileSync('src/core/api/handlers/dd_utils_api.ts', 'utf8');
		expect(uploadSrc).toContain('sweepReferenceImagesAsync');
		expect(uploadSrc).toContain('sweepStagedOrphansAsync');
		expect(utilsSrc).toContain('listStagedFilesAsync');
	});

	test('MediaJobManager enforces bounded media queue depth, and per-user cap', () => {
		expect(jobsTest.MAX_MEDIA_JOBS_PER_USER).toBe(8);
		expect(jobsTest.MAX_MEDIA_QUEUE_DEPTH).toBe(32);
		const mgr = new MediaJobManager({ budgets: { media: 1 }, pfileBeatMs: 0, lockHeartbeatMs: 0 });
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const ids: string[] = [];
		try {
			const first = mgr.submit(
				'sec7_w6_media',
				async () => {
					await gate;
					return 'ok';
				},
				{ lane: 'media', userId: 777001 },
			);
			ids.push(first.id);
			for (let i = 1; i < jobsTest.MAX_MEDIA_JOBS_PER_USER; i += 1) {
				const j = mgr.submit(
					'sec7_w6_media',
					async () => {
						await gate;
						return 'ok';
					},
					{ lane: 'media', userId: 777001 },
				);
				ids.push(j.id);
			}
			expect(() =>
				mgr.submit('sec7_w6_media', async () => 'ok', { lane: 'media', userId: 777001 }),
			).toThrow(expect.objectContaining({ code: 'rate.limited' }));
		} finally {
			release();
			for (const id of ids) mgr.stop(id);
			expect(existsSync('src/core/media/jobs.ts')).toBe(true);
		}
	});

	test('import_conform.ts avoids BigInt on huge digit runs and caps echoed strings', () => {
		const src = readFileSync('src/core/tools/import_conform.ts', 'utf8');
		expect(src).toContain('trimmed.length < boundStr.length');
		expect(src).toContain('digits.slice(0, 64)');
	});

	test('media_zip.ts enforces case-insensitive checks, lstat symlink refusal, and post-realpath ownership', () => {
		expect(parseMediaFileName('test99_TEST3_952680.jpg'.toLowerCase())).toEqual({
			componentTipo: 'test99',
			sectionTipo: 'test3',
			sectionId: 952680,
		});
		const src = readFileSync('tools/tool_export/server/writers/media_zip.ts', 'utf8');
		expect(src).toContain('linkInfo.isSymbolicLink()');
		expect(src).toContain('parseMediaFileName(name.toLowerCase())');
		expect(src).toContain('ownDir.realDir.toLowerCase()');
	});

	test('MARC21, Zotero, and CSV importers enforce array checks, file caps, worker caps, and timeouts', () => {
		expect(MAX_CSV_IMPORT_FILES).toBe(64);
		expect(MAX_CSV_WORKERS_GLOBAL).toBe(2);
		expect(MAX_CSV_WORKERS_PER_USER).toBe(1);
		expect(CSV_WORKER_TIMEOUT_MS).toBe(30_000);
		const marc = readFileSync('tools/tool_import_marc21/server/index.ts', 'utf8');
		const zotero = readFileSync('tools/tool_import_zotero/server/index.ts', 'utf8');
		expect(marc).toContain('MAX_MARC_FILES_DATA = 64');
		expect(marc).toContain('!Array.isArray(o.files_data)');
		expect(zotero).toContain('parseZoteroFilesData(o.files_data)');
		expect(zotero).toContain('!Array.isArray(raw)');
		// The CSV slots are measured by outcome in csv_ingest_ceiling_native (RDA-145/186).
	});
});

/**
 * Wave S3-10 (B05_media_core) regression tests: SEC7-130, 131, 133..135, 137..144, 146..148
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../../src/config/config.ts';
import { archiveFilePath, sha256File } from '../../src/core/archive/manifest.ts';
import { rewriteReferenceColumn } from '../../src/core/archive/skipped_references.ts';
import { buildOcrArgv } from '../../src/core/media/engine/pdf.ts';
import { killActiveMediaSubprocesses, runBinary } from '../../src/core/media/engine/spawn.ts';
import { assertMediaItemShapes, __test as itemShapeTest } from '../../src/core/media/item_shape.ts';
import { buildSubtitlesText } from '../../src/core/media/tools/subtitles.ts';
import { fileVersionTokenAsync, versionedMediaUrlAsync } from '../../src/core/media/url_version.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import {
	toolExportComponentsWithParent,
	toolExportComponentsWithReferences,
} from '../../tools/tool_export/server/tool_export.ts';
import {
	ACL_DENIED_COMPONENT,
	ACL_GRANTED_COMPONENT,
	ACL_GRANTED_SECTION,
	ACL_NON_ADMIN_USER_ID,
	installAclIdentityFixture,
	removeAclIdentityFixture,
} from '../helpers/acl_identity_fixture.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { refusalOf } from '../helpers/refusal.ts';

const ROOT = join(import.meta.dir, '../..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

describe('SEC7-130: skipped_references decodes JSON unicode escapes', () => {
	test('unicode-escaped section_tipo does not bypass rewriteReferenceColumn', () => {
		const escaped = JSON.stringify({
			dd1: [{ section_tipo: 'PLACEHOLDER', section_id: 42 }],
		}).replace('PLACEHOLDER', '\\u0064d1324');
		const ledger = {
			tally: { remapped: 0, dropped: 0, dropped_targets: [], dropped_unlisted: 0 },
			listed: new Map(),
		};
		const refs = {
			sections: new Set(['dd1324']),
			remap: new Map([['dd1324', new Map([[42, 99]])]]),
			archivedNames: new Map(),
		};
		const out = rewriteReferenceColumn(escaped, refs as never, 'test3/1', ledger as never);
		expect(out).not.toBe(escaped);
		expect(out).toContain('"section_id":99');
	});
});

describe('SEC7-131: archive manifest symlink refusal and O_NOFOLLOW sha256File', () => {
	test('sha256File refuses a symlink and archiveFilePath refuses escaping manifest symlink', () => {
		const dir = mkdtempSync(join(tmpdir(), 'sec7-w10-arch-'));
		const outside = mkdtempSync(join(tmpdir(), 'sec7-w10-out-'));
		try {
			const secret = join(outside, 'secret.txt');
			writeFileSync(secret, 'top-secret');
			const link = join(dir, 'manifest.json');
			symlinkSync(secret, link);
			expect(() => archiveFilePath(dir, 'manifest.json')).toThrow();
			expect(() => sha256File(link)).toThrow();
		} finally {
			rmSync(dir, { recursive: true, force: true });
			rmSync(outside, { recursive: true, force: true });
		}
	});
});

describe('SEC7-133 & SEC7-134: media item cap and OCR bounds', () => {
	test('assertMediaItemShapes rejects arrays over MAX_MEDIA_ITEMS_PER_COMPONENT', () => {
		const items = Array.from({ length: itemShapeTest.MAX_MEDIA_ITEMS_PER_COMPONENT + 1 }, () => ({
			lang: 'lg-eng',
		}));
		expect(() => assertMediaItemShapes('test80', [{ value: items }])).toThrow();
	});

	test('buildOcrArgv bounds --jobs and --tesseract-timeout', () => {
		const jobsOf = (argv: string[]) => argv[argv.indexOf('--jobs') + 1];
		const argv = buildOcrArgv('/in.pdf', '/out.pdf', 'lg-eng');
		// the configured number of workers, never ocrmypdf's own default (every core)
		expect(jobsOf(argv)).toBe(String(config.media.pdfOcrWorkers));
		expect(jobsOf(buildOcrArgv('/in.pdf', '/out.pdf', 'lg-eng', 4))).toBe('4');
		expect(argv).toContain('--tesseract-timeout');
		expect(argv).toContain('120');
	});
});

describe('SEC7-142: buildSubtitlesText rejects unbounded/invalid maxCharLine', () => {
	test('rejects negative, tiny, fractional, and oversized maxCharLine', () => {
		for (const bad of [-5, 0, 1, 9, 10.5, 1001, Number.NaN]) {
			const res = buildSubtitlesText({
				sourceText: 'hello world',
				maxCharLine: bad,
				total_ms: 5000,
			});
			expect(res.data).toBe(false);
		}
	});
});

describe('SEC7-146: fileVersionTokenAsync & versionedMediaUrlAsync', () => {
	test('returns mtime-size token asynchronously and leaves non-media URLs untouched', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'sec7-w10-ver-'));
		try {
			const file = join(dir, 'a.bin');
			writeFileSync(file, 'hello');
			const tok = await fileVersionTokenAsync(file);
			expect(tok).toMatch(/^\d+-5$/);
			expect(await versionedMediaUrlAsync('https://example.org/x.jpg')).toBe(
				'https://example.org/x.jpg',
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('SEC7-134: stopping a converter stops the processes it started', () => {
	/** Killed, but its parent has not read its end: a container whose PID 1 reaps nothing keeps these. */
	const isZombie = (pid: number): boolean => {
		const { stdout } = Bun.spawnSync(['ps', '-o', 'stat=', '-p', String(pid)]);
		return stdout.toString().trim().startsWith('Z');
	};
	const alive = (pid: number): boolean => {
		try {
			process.kill(pid, 0);
			return !isZombie(pid);
		} catch {
			// swallow:probe no such process: it is gone
			return false;
		}
	};

	/** Run a converter that starts a worker of its own, end it with `stop`; did the worker survive? */
	const workerSurvives = async (
		options: Parameters<typeof runBinary>[1],
		stop: () => void = () => {},
		noise = '',
	): Promise<boolean> => {
		let worker = 0;
		const started = Promise.withResolvers<void>();
		const run = runBinary(['/bin/sh', '-c', `sleep 60 & echo $! >&2; ${noise} wait`], {
			...options,
			// stderr: a run that streams stdout has no cap on it
			onStderr: (text) => {
				worker ||= Number.parseInt(text, 10);
				started.resolve();
			},
		});
		const ended = run.then(
			() => null,
			(error: unknown) => error, // an abort or an overflow rejects: the outcome is the worker's
		);
		await Promise.race([started.promise, ended]);
		stop();
		await ended;
		expect(worker, 'the worker did start').toBeGreaterThan(1);
		for (let wait = 0; wait < 100 && alive(worker); wait++) await Bun.sleep(10);
		const survived = alive(worker);
		if (survived) process.kill(worker, 'SIGKILL');
		return survived;
	};

	test('at the time limit, at the silence limit, on abort, on too much output and at shutdown', async () => {
		const abort = new AbortController();
		const survived = {
			timeout: await workerSurvives({ timeoutMs: 300 }),
			idle: await workerSurvives({ idleTimeoutMs: 300 }),
			abort: await workerSurvives({ signal: abort.signal }, () => abort.abort()),
			output: await workerSurvives(
				{ maxStdoutBytes: 64 },
				undefined,
				`sleep 0.2; echo ${'x'.repeat(99)};`,
			),
			shutdown: await workerSurvives({}, () => killActiveMediaSubprocesses()),
		};
		expect(survived).toEqual({
			timeout: false,
			idle: false,
			abort: false,
			output: false,
			shutdown: false,
		});
	}, 30_000);
});

describe('SEC7-133..148: Wave S3-10 source contracts', () => {
	test('media/archive/importer/export hardening contracts hold', () => {
		expect(read('src/core/media/ingest/upload.ts')).toContain('admitClaimedAssembly(');
		expect(read('src/core/media/file_ops.ts')).toContain('withMoverAvHold');
		expect(read('src/core/media/file_ops.ts')).toContain('linkSync(src, target)');
		expect(read('tools/tool_transcription/server/index.ts')).toContain(
			'max_charline must be an integer between 10 and 1000',
		);
		expect(read('src/core/tools/import_conform.ts')).toContain('cutData(data)');
		// the header's shape alone: which section may be linked is the save door's answer (RDA-328)
		expect(read('src/core/tools/import_conform.ts')).toContain('SAFE_TIPO.test(suffix)');
	});
});

describe.if(DB_READY)(
	'SEC7-148: the two checkbox gates of the export judge every pair they are given',
	() => {
		beforeAll(installAclIdentityFixture);
		afterAll(removeAclIdentityFixture);

		test.each([
			['components_with_parent', toolExportComponentsWithParent],
			['components_with_references', toolExportComponentsWithReferences],
		] as const)(
			'%s refuses one unreadable pair, for a reader of the section too',
			async (_name, action) => {
				const reader = await resolvePrincipal(ACL_NON_ADMIN_USER_ID);
				const noGrant = { userId: 999_999_942, isGlobalAdmin: false, isDeveloper: false };
				const ask = (principal: Principal, tipos: string[]) =>
					action({
						principal,
						userId: principal.userId,
						options: {
							section_tipo: ACL_GRANTED_SECTION,
							components: tipos.map((tipo) => ({ tipo, section_tipo: ACL_GRANTED_SECTION })),
						},
					} as never);
				// the control: what the reader may read is answered
				const answer = await ask(reader, [ACL_GRANTED_COMPONENT]);
				expect(Object.keys(answer.data as object)).toEqual([ACL_GRANTED_COMPONENT]);
				for (const [principal, tipos] of [
					[reader, [ACL_GRANTED_COMPONENT, ACL_DENIED_COMPONENT]],
					[noGrant, [ACL_GRANTED_COMPONENT]],
				] as [Principal, string[]][]) {
					const refused = await refusalOf(ask(principal, tipos));
					expect(refused.code).toBe('perm.denied');
				}
			},
		);
	},
);

/**
 * Wave S3-10 (B05_media_core) regression tests: SEC7-130, 131, 133..135, 137..148
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archiveFilePath, sha256File } from '../../src/core/archive/manifest.ts';
import { rewriteReferenceColumn } from '../../src/core/archive/skipped_references.ts';
import { DedaloError } from '../../src/core/errors/index.ts';
import { buildOcrArgv } from '../../src/core/media/engine/pdf.ts';
import { assertMediaItemShapes, __test as itemShapeTest } from '../../src/core/media/item_shape.ts';
import { buildSubtitlesText } from '../../src/core/media/tools/subtitles.ts';
import { fileVersionTokenAsync, versionedMediaUrlAsync } from '../../src/core/media/url_version.ts';
import { toolExportComponentsWithReferences } from '../../tools/tool_export/server/tool_export.ts';
import { DB_READY } from '../helpers/db_ready.ts';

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
		const argv = buildOcrArgv('/in.pdf', '/out.pdf', 'lg-eng');
		expect(argv).toContain('--jobs');
		expect(argv).toContain('1');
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

describe('SEC7-133..148: Wave S3-10 source contracts', () => {
	test('media/archive/importer/export hardening contracts hold', () => {
		expect(read('src/core/media/component_emit.ts')).toContain('scanFilesInfoAsync');
		expect(read('src/core/media/engine/spawn.ts')).toContain('killProcessGroup');
		expect(read('src/core/media/engine/admission.ts')).toContain('signal?: AbortSignal');
		expect(read('src/core/media/ingest/upload.ts')).toContain('admitClaimedAssembly(');
		expect(read('src/core/media/file_ops.ts')).toContain('withMoverAvHold');
		expect(read('src/core/media/file_ops.ts')).toContain('linkSync(src, target)');
		expect(read('src/core/media/jobs.ts')).toContain('async jobsForRecordAsync(');
		expect(read('src/core/media/jobs.ts')).toContain('async jobsForUserAsync(');
		expect(read('src/core/api/activity.ts')).toContain('jobsForUserAsync');
		expect(read('src/core/api/handlers/dd_utils_api.ts')).toContain('jobsForRecordAsync');
		expect(read('src/core/media/stem_address.ts')).toContain('readMatrixRecordBatch');
		expect(read('src/core/media/tools/crop_coin_pair.ts')).toContain('ALLOWED_CROP_EXTENSIONS');
		expect(read('tools/tool_transcription/server/index.ts')).toContain(
			'max_charline must be an integer between 10 and 1000',
		);
		expect(read('src/core/tools/import_csv_execute.ts')).toContain('pushCappedIssue');
		expect(read('src/core/tools/import_conform.ts')).toContain('truncateIssueData');
		expect(read('src/core/tools/import_conform.ts')).toContain('targets.includes(suffix)');
		expect(read('tools/tool_bibliography_acquisition/server/index.ts')).toContain(
			'MAX_AUTHORS_PER_PUBLICATION',
		);
		expect(read('tools/tool_bibliography_acquisition/server/index.ts')).toContain(
			'MAX_COMMIT_BATCH_MS',
		);
		expect(read('src/core/section/indexation_grid.ts')).toContain('versionedMediaUrlAsync');
	});

	test.if(DB_READY)(
		'SEC7-148: toolExportComponentsWithReferences refuses unauthorized (section_tipo, tipo) pair',
		async () => {
			const noGrant = { userId: 999_999_942, isGlobalAdmin: false, isDeveloper: false };
			const err = await toolExportComponentsWithReferences({
				principal: noGrant,
				userId: noGrant.userId,
				options: { components: [{ tipo: 'test52', section_tipo: 'test3' }] },
			} as never).catch((error: unknown) => error);
			expect(err).toBeInstanceOf(DedaloError);
			expect((err as DedaloError).code).toBe('perm.denied');
		},
	);
});

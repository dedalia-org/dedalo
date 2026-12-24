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

describe('SEC7-133..148: Wave S3-10 source contracts', () => {
	test('media/archive/importer/export hardening contracts hold', () => {
		expect(read('src/core/media/engine/spawn.ts')).toContain('killProcessGroup');
		expect(read('src/core/media/ingest/upload.ts')).toContain('admitClaimedAssembly(');
		expect(read('src/core/media/file_ops.ts')).toContain('withMoverAvHold');
		expect(read('src/core/media/file_ops.ts')).toContain('linkSync(src, target)');
		expect(read('src/core/media/jobs.ts')).toContain('async jobsForRecordAsync(');
		expect(read('src/core/media/jobs.ts')).toContain('async jobsForUserAsync(');
		expect(read('src/core/api/activity.ts')).toContain('jobsForUserAsync');
		expect(read('src/core/api/handlers/dd_utils_api.ts')).toContain('jobsForRecordAsync');
		expect(read('tools/tool_transcription/server/index.ts')).toContain(
			'max_charline must be an integer between 10 and 1000',
		);
		expect(read('src/core/tools/import_conform.ts')).toContain('cutData(data)');
		// the header's shape alone: which section may be linked is the save door's answer (RDA-328)
		expect(read('src/core/tools/import_conform.ts')).toContain('SAFE_TIPO.test(suffix)');
		expect(read('src/core/section/indexation_grid.ts')).toContain('versionedMediaUrlAsync');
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

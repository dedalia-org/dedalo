/**
 * Wave S3-11 (B06_importers) regression tests: SEC7-149..157
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { wireMessage } from '../../src/core/errors/convert.ts';
import { DedaloError } from '../../src/core/errors/index.ts';
import { buildCropArgv, buildRotateArgv } from '../../src/core/media/engine/imagemagick.ts';
import { buildExtractArgv } from '../../src/core/media/engine/pdf.ts';
import { isSafeDtypeKey, isSafeModelSegment } from '../../src/core/model_store/model_path.ts';
import { fileEvidence } from '../../src/core/model_store/model_store.ts';
import { authorizeRecordAccess } from '../../src/core/security/write_door.ts';
import {
	__test as ceilingTest,
	openImportCeiling,
	weighJsonArray,
} from '../../src/core/tools/import_ceiling.ts';
import {
	extractDownloadUrl,
	extractGalleyViewUrl,
} from '../../tools/tool_bibliography_acquisition/server/lib/sources/ojs_oai/parser.ts';
import { __test as transcriptionServerTest } from '../../tools/tool_transcription/server/index.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { refusalOfSync } from '../helpers/refusal.ts';

const ROOT = join(import.meta.dir, '../..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

describe('SEC7-150: weighJsonArray enforces JSON_MAX_NESTING_DEPTH', () => {
	test('rejects nesting deeper than JSON_MAX_NESTING_DEPTH before JSON.parse', () => {
		const deep = `${'['.repeat(ceilingTest.JSON_MAX_NESTING_DEPTH + 1)}1${']'.repeat(ceilingTest.JSON_MAX_NESTING_DEPTH + 1)}`;
		// RDA-1659: a bound of the uploaded file is the caller's to fix, and the sentence names it.
		const refusal = refusalOfSync(() =>
			weighJsonArray(deep, openImportCeiling({ maxRecords: 1000, maxUnits: 10_000 }), 'test.json'),
		);
		expect(refusal.code).toBe('request.invalid');
		expect(wireMessage(refusal)).toBe(
			`test.json: its JSON is nested more than ${ceilingTest.JSON_MAX_NESTING_DEPTH} levels deep`,
		);
		const okDepth = `${'['.repeat(ceilingTest.JSON_MAX_NESTING_DEPTH)}1${']'.repeat(ceilingTest.JSON_MAX_NESTING_DEPTH)}`;
		expect(() =>
			weighJsonArray(
				okDepth,
				openImportCeiling({ maxRecords: 1000, maxUnits: 10_000 }),
				'test.json',
			),
		).not.toThrow();
	});
});

describe('SEC7-153: ImageMagick and Poppler argv builders reject unsafe arguments', () => {
	test('buildRotateArgv rejects non-finite degrees and injection background_color', () => {
		expect(() =>
			buildRotateArgv('/a.jpg', '/b.jpg', Number.POSITIVE_INFINITY, 'default', null),
		).toThrow();
		expect(() => buildRotateArgv('/a.jpg', '/b.jpg', 90, 'default', '%[fx:1+1]')).toThrow();
		expect(() => buildRotateArgv('/a.jpg', '/b.jpg', 90, 'default', '@/etc/passwd')).toThrow();
		expect(() => buildRotateArgv('/a.jpg', '/b.jpg', 90, 'default', '#ffffff')).not.toThrow();
	});

	test('buildCropArgv rejects NaN/negative/zero dimensions', () => {
		expect(() =>
			buildCropArgv('/a.jpg', '/b.jpg', { x: Number.NaN, y: 0, width: 10, height: 10 }),
		).toThrow();
		expect(() => buildCropArgv('/a.jpg', '/b.jpg', { x: 0, y: 0, width: 0, height: 10 })).toThrow();
	});

	test('buildExtractArgv rejects non-integer or <1 page bounds', () => {
		expect(() => buildExtractArgv('/a.pdf', { method: 'text', pageIn: 0, pageOut: 1 })).toThrow();
		expect(() => buildExtractArgv('/a.pdf', { method: 'text', pageIn: 1.5, pageOut: 2 })).toThrow();
		expect(() =>
			buildExtractArgv('/a.pdf', { method: 'text', pageIn: 1, pageOut: 2 }),
		).not.toThrow();
	});
});

describe('SEC7-155: fileEvidence confines modelId and file via resolveStoreTarget', () => {
	test('reads and removes nothing outside the store root', () => {
		const store = mkdtempSync(join(tmpdir(), 'sec7-w11-store-'));
		const outside = mkdtempSync(join(tmpdir(), 'sec7-w11-out-'));
		try {
			const secret = join(outside, 'secret.bin');
			writeFileSync(secret, 'secret');
			const inside = join(store, 'org/model/config.json');
			mkdirSync(dirname(inside), { recursive: true });
			writeFileSync(inside, '{"model_type":"whisper"}');
			// CONTROL: a file inside the store IS read, and IS removed by a repair
			expect(fileEvidence(store, 'org/model', 'config.json')).toMatchObject({
				present: true,
				plausible: true,
			});
			const up = `../${basename(outside)}`;
			for (const [model, file] of [
				[up, 'secret.bin'],
				['org', `../${up}/secret.bin`],
				['org/model', secret],
			] as const) {
				expect(fileEvidence(store, model, file), model).toMatchObject({
					present: false,
					size: 0,
					plausible: false,
					expected: null,
				});
				transcriptionServerTest.discardFile(store, model, file);
				expect(existsSync(secret), `${model} ${file}`).toBe(true);
			}
			transcriptionServerTest.discardFile(store, 'org/model', 'config.json');
			expect(existsSync(inside)).toBe(false);
		} finally {
			rmSync(store, { recursive: true, force: true });
			rmSync(outside, { recursive: true, force: true });
		}
		expect(isSafeModelSegment('Xenova/whisper-small')).toBe(true);
		expect(isSafeModelSegment('../evil')).toBe(false);
		expect(isSafeModelSegment('org/../../etc')).toBe(false);
		expect(isSafeModelSegment('/abs/path')).toBe(false);
		expect(isSafeModelSegment('org//model')).toBe(false);
		expect(isSafeDtypeKey('encoder_model')).toBe(true);
		expect(isSafeDtypeKey('a/b')).toBe(false);
		expect(isSafeDtypeKey('../x')).toBe(false);
	});
});

describe('SEC7-149..157: Wave S3-11 source contracts', () => {
	// The CSV doors: tool_import_dedalo_csv.test.ts. The RDF record scope: tool_import_rdf.test.ts.
	test('an OJS galley or download link is http(s), or absent', () => {
		const galley = (href: string) => `<a class="obj_galley_link pdf" href="${href}">PDF</a>`;
		const file = (href: string) => `<a href="${href}">PDF</a>`;
		const base = 'https://j.org/article/view/1';
		for (const scheme of ['javascript:', 'file://', 'data:text/html,']) {
			const bad = `${scheme}/article/download/1/2/3`;
			expect(extractGalleyViewUrl(galley(bad), base), bad).toBeNull();
			expect(extractDownloadUrl(file(bad), base), bad).toBeNull();
		}
		const good = 'https://j.org/article/download/1/2/3';
		expect(extractGalleyViewUrl(galley(good), base)).toBe(good);
		expect(extractDownloadUrl(file(good), base)).toBe(good);
	});

	test('RDF link order, ASR store segments and job identity', () => {
		const rdfExec = read('tools/tool_import_rdf/server/rdf_import_execute.ts');
		const applyIdx = rdfExec.indexOf('async function resolveOrPendIntermediate(');
		const applyBody = rdfExec.slice(
			applyIdx,
			rdfExec.indexOf('async function applyIntermediate(', applyIdx),
		);
		// a removed call is -1, which is less than any index
		expect(applyBody.indexOf('await writeRefusal(')).toBeGreaterThan(-1);
		expect(applyBody.indexOf('await writeRefusal(')).toBeLessThan(
			applyBody.indexOf('await linkedIntermediate('),
		);
		expect(applyBody.indexOf('await linkedIntermediate(')).toBeLessThan(
			applyBody.indexOf('await createRefusal('),
		);
		const trans = read('tools/tool_transcription/server/index.ts');
		expect(trans).toContain('!isSafeModelSegment(raw)');
		expect(read('src/core/tools/transcription_local_asr.ts')).toContain(
			'the transcriber no longer has this job',
		);
		expect(read('src/core/model_store/model_catalog.ts')).toContain(
			'isSafeModelSegment(entry.name)',
		);
		expect(read('src/core/model_store/model_catalog.ts')).toContain('isSafeDtypeKey(k)');
	});

	test.if(DB_READY)(
		'SEC7-149: authorizeRecordAccess refuses unprivileged write target',
		async () => {
			const noGrant = { userId: 999_999_942, isGlobalAdmin: false, isDeveloper: false };
			const err = await authorizeRecordAccess(
				noGrant,
				{ section_tipo: 'test3', component_tipo: 'test3', section_id: 1 },
				{ mode: 'write', level: 2, sectionFloor: 1, door: 'tool_import_rdf.probe' },
			).catch((error: unknown) => error);
			expect(err).toBeInstanceOf(DedaloError);
			expect((err as DedaloError).code).toBe('perm.denied');
		},
	);
});

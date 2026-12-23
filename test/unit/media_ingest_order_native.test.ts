/**
 * The ingest move does its refusals FIRST and its cross-volume step on the STAGED
 * file, never on the live master.
 *
 * RCY-216 — a component_pdf upload that is then REFUSED (staged file missing, a
 * contradicting / disallowed extension) stopped the record's live OCR job anyway:
 * supersedeLiveOcr ran before addFile's own refusals. Now every refusal precedes it.
 *
 * RCY-213 — DEDALO_UPLOAD_TMP_SUBDIR was not confined: a value outside the media
 * root (another device) made every re-upload back the LIVE master up into deleted/
 * and then fail the move. The base is confined (stagingBaseOf), and the staged
 * bytes cross to the target's directory before anything live is touched.
 */
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { mediaTypeOf } from '../../src/core/concepts/media.ts';
import { addFile, stagingBaseOf, stagingDir } from '../../src/core/media/ingest/add_file.ts';
import { processUploadedFile } from '../../src/core/media/ingest/process_uploaded_file.ts';
import { mediaJobs } from '../../src/core/media/jobs.ts';
import { buildMediaLocation, type MediaPathOptions } from '../../src/core/media/path.ts';
import { mustGet } from '../helpers/assert.ts';
import { scratchMediaRoot } from '../helpers/media_scratch_root.ts';
import { refusalOf } from '../helpers/refusal.ts';

const ROOT = scratchMediaRoot('ingest_order');
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
const pathOpts: MediaPathOptions = { initialMediaPath: '', maxItemsFolder: null, mediaRoot: ROOT };
const pdf = mustGet(mediaTypeOf('component_pdf'), 'component_pdf');
const image = mustGet(mediaTypeOf('component_image'), 'component_image');
const USER = 77;
const KEY = 'kd_order';

function stage(name: string, bytes: string): string {
	const dir = stagingDir(USER, KEY, ROOT);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, name), bytes);
	return join(dir, name);
}

describe('RCY-216: a refused pdf upload never stops the record’s live OCR', () => {
	const identity = { componentTipo: 'test85', sectionTipo: 'test3', sectionId: 9_216, lang: null };
	const ocrTarget = {
		section_tipo: identity.sectionTipo,
		section_id: identity.sectionId,
		component_tipo: identity.componentTipo,
		lang: null,
		quality: pdf.defaultQuality,
		label: `${pdf.defaultQuality} (OCR)`,
	};

	for (const [label, tmpName, extension, staged] of [
		['the staged file is gone', 'gone.pdf', 'pdf', false],
		['the declared extension contradicts the staged name', 'a.pdf', 'doc', true],
		['the staged extension is not a pdf-model upload', 'a.exe', '', true],
	] as const) {
		test(label, async () => {
			if (staged) stage(tmpName, '%PDF-1.4\n%%EOF\n');
			let release: () => void = () => undefined;
			let jobSignal: AbortSignal | null = null;
			const job = mediaJobs.submit(
				'pdf_ocr',
				({ signal }) => {
					jobSignal = signal;
					return new Promise<void>((resolve) => {
						release = resolve;
						signal.addEventListener('abort', () => resolve());
					});
				},
				{ lane: 'media', userId: USER, target: ocrTarget },
			);
			await Bun.sleep(0); // the worker starts: its signal is the one a stop aborts
			try {
				const refusal = await refusalOf(
					processUploadedFile({
						spec: pdf,
						identity,
						pathOpts,
						userId: USER,
						keyDir: KEY,
						tmpName,
						extension,
					}),
				);
				expect(refusal.code).toMatch(/^media\./);
				// the live OCR was NOT stopped by an upload that was refused
				expect(mustGet<AbortSignal>(jobSignal, 'the OCR worker ran').aborted).toBe(false);
			} finally {
				release();
				mediaJobs.stop(job.id);
			}
		});
	}
});

describe('RCY-213: the staging base is confined; nothing live moves before the cross-volume step', () => {
	test('a subdir outside the media root, the root itself, or a served type folder is refused', () => {
		for (const subdir of ['../elsewhere', '/var/tmp/staging', '.', '', 'image/tmp', 'av']) {
			expect(() => stagingBaseOf(ROOT, subdir)).toThrow(/DEDALO_UPLOAD_TMP_SUBDIR/);
		}
		expect(stagingBaseOf(ROOT, 'upload/service_upload/tmp')).toBe(
			join(ROOT, 'upload/service_upload/tmp'),
		);
	});

	test('a staged → target rename that fails (EXDEV) leaves the live master in place, and the bytes staged', () => {
		const identity = {
			componentTipo: 'test99',
			sectionTipo: 'test3',
			sectionId: 9_213,
			lang: null,
		};
		const master = buildMediaLocation(
			image,
			identity,
			image.originalQuality,
			'jpg',
			pathOpts,
		).absolutePath;
		mkdirSync(dirname(master), { recursive: true });
		writeFileSync(master, 'LIVE MASTER');
		const staged = stage('new.jpg', 'NEW BYTES');
		const realRename = fs.renameSync;
		const rename = spyOn(fs, 'renameSync').mockImplementation(((
			from: fs.PathLike,
			to: fs.PathLike,
		) => {
			if (String(from) === staged) {
				throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' });
			}
			return realRename(from, to);
		}) as typeof fs.renameSync);
		try {
			expect(() =>
				addFile({
					spec: image,
					identity,
					pathOpts,
					userId: USER,
					keyDir: KEY,
					tmpName: 'new.jpg',
					extension: 'jpg',
				}),
			).toThrow(/EXDEV/);
		} finally {
			rename.mockRestore();
		}
		expect(readFileSync(master, 'utf8')).toBe('LIVE MASTER');
		expect(existsSync(join(dirname(master), 'deleted'))).toBe(false);
		expect(readFileSync(staged, 'utf8')).toBe('NEW BYTES');
		// and with the rename allowed, the same call publishes and backs the master up
		addFile({
			spec: image,
			identity,
			pathOpts,
			userId: USER,
			keyDir: KEY,
			tmpName: 'new.jpg',
			extension: 'jpg',
		});
		expect(readFileSync(master, 'utf8')).toBe('NEW BYTES');
		expect(readdirSync(join(dirname(master), 'deleted'))).toHaveLength(1);
		expect(readdirSync(dirname(master)).filter((name) => name.includes('.tmp.'))).toEqual([]);
	});

	/** A live master + a staged upload for `sectionId`, and the call that ingests it. */
	function finalRenameSituation(sectionId: number) {
		const identity = { componentTipo: 'test99', sectionTipo: 'test3', sectionId, lang: null };
		const master = buildMediaLocation(
			image,
			identity,
			image.originalQuality,
			'jpg',
			pathOpts,
		).absolutePath;
		mkdirSync(dirname(master), { recursive: true });
		writeFileSync(master, 'LIVE MASTER');
		const staged = stage(`n${sectionId}.jpg`, 'NEW BYTES');
		const ingest = () =>
			addFile({
				spec: image,
				identity,
				pathOpts,
				userId: USER,
				keyDir: KEY,
				tmpName: `n${sectionId}.jpg`,
				extension: 'jpg',
			});
		const deleted = join(dirname(master), 'deleted');
		const stem = basename(master).replace(/\.[^.]+$/, '');
		// this record's backups only: the bucket's deleted/ is shared with the other legs
		const backups = () =>
			existsSync(deleted) ? readdirSync(deleted).filter((name) => name.startsWith(stem)) : [];
		return { master, staged, ingest, deleted, backups };
	}

	/** renameSync failing for the renames `fails` picks (the rest really rename). */
	function failingRename(fails: (from: string, to: string) => boolean) {
		const realRename = fs.renameSync;
		return spyOn(fs, 'renameSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
			if (fails(String(from), String(to))) {
				throw Object.assign(new Error(`forced EIO ${String(from)}`), { code: 'EIO' });
			}
			return realRename(from, to);
		}) as typeof fs.renameSync);
	}

	test('a FINAL rename (incoming → master) that fails puts the master back and the bytes back in staging (C5 review)', () => {
		const s = finalRenameSituation(9_214);
		const rename = failingRename((from, to) => from.includes('.tmp.') && to === s.master);
		try {
			expect(s.ingest).toThrow(/forced EIO .*\.tmp\./);
		} finally {
			rename.mockRestore();
		}
		expect(readFileSync(s.master, 'utf8')).toBe('LIVE MASTER');
		expect(s.backups()).toEqual([]);
		expect(readFileSync(s.staged, 'utf8')).toBe('NEW BYTES');
		expect(readdirSync(dirname(s.master)).filter((name) => name.includes('.tmp.'))).toEqual([]);
	});

	test('a RESTORE that fails too keeps the ingest error, returns the staged bytes, and the master stays in deleted/ (C5 review)', () => {
		const s = finalRenameSituation(9_215);
		const errors = spyOn(console, 'error').mockImplementation(() => {});
		const rename = failingRename(
			(from, to) =>
				(from.includes('.tmp.') && to === s.master) ||
				(from.includes('/deleted/') && to === s.master),
		);
		try {
			// the INGEST's error, not the restore's
			expect(s.ingest).toThrow(/forced EIO .*\.tmp\./);
			expect(errors.mock.calls.flat().join(' ')).toContain('could not be restored');
		} finally {
			rename.mockRestore();
			errors.mockRestore();
		}
		expect(readFileSync(s.staged, 'utf8')).toBe('NEW BYTES');
		const kept = s.backups();
		expect(kept).toHaveLength(1);
		expect(readFileSync(join(s.deleted, String(kept[0])), 'utf8')).toBe('LIVE MASTER');
	});

	test('a .tif over a .jpg master, and the final rename fails: both previous files are back, the bytes staged', () => {
		const s = finalRenameSituation(9_217);
		const raw = s.master.replace(/\.jpg$/, '.tif');
		writeFileSync(raw, 'PREVIOUS TIF');
		const staged = stage('n9217.tif', 'NEW TIF');
		const ingest = () =>
			addFile({
				spec: image,
				identity: { componentTipo: 'test99', sectionTipo: 'test3', sectionId: 9_217, lang: null },
				pathOpts,
				userId: USER,
				keyDir: KEY,
				tmpName: 'n9217.tif',
				extension: 'tif',
			});
		const rename = failingRename((from, to) => from.includes('.tmp.') && to === raw);
		try {
			expect(ingest).toThrow(/forced EIO/);
		} finally {
			rename.mockRestore();
		}
		expect(readFileSync(s.master, 'utf8')).toBe('LIVE MASTER');
		expect(readFileSync(raw, 'utf8')).toBe('PREVIOUS TIF');
		expect(s.backups()).toEqual([]);
		expect(readFileSync(staged, 'utf8')).toBe('NEW TIF');
		// and with the rename allowed, both are in deleted/
		ingest();
		expect(readFileSync(raw, 'utf8')).toBe('NEW TIF');
		expect(existsSync(s.master)).toBe(false);
		const kept = s.backups().map((name) => readFileSync(join(s.deleted, name), 'utf8'));
		expect(kept.sort()).toEqual(['LIVE MASTER', 'PREVIOUS TIF']);
	});
});

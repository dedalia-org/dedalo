/**
 * The failure lines of an ok:true media payload carry the error-system sentence,
 * never an exception's raw text (RCY-215, RCY-229).
 *
 * update_cache `errors`, tool_upload `derivative_errors` and a job's `data` reach
 * ordinary curators (level 2), and the raw text of an ImageMagick/ffmpeg/fs failure
 * — or a DedaloError's LOG-only `message` — names absolute server paths. Every media
 * door now builds such a line through wireLine (src/core/media/wire_line.ts): the
 * label + wireMessage on the wire, the raw text in the server log.
 *
 * RCZ-121/272 (Z5): the job frame's `errors` (ONE door, recordFailure — an
 * untyped worker throw carries its internal sentence, never its text) and an av
 * job's `faststart_error` (a FIXED sentence; the reason names the temp path,
 * the binary and its stderr) are pinned by OUTCOME below.
 */

import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { config } from '../../src/config/config.ts';
import { mediaTypeOf } from '../../src/core/concepts/media.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { FASTSTART_DEGRADED_SENTENCE, faststartErrorOf } from '../../src/core/media/av_versions.ts';
import { resolveMagick } from '../../src/core/media/engine/binaries.ts';
import { runBinary } from '../../src/core/media/engine/spawn.ts';
import { MediaJobManager } from '../../src/core/media/jobs.ts';
import { buildMediaLocation, type MediaPathOptions } from '../../src/core/media/path.ts';
import { regenerateMediaDerivatives } from '../../src/core/media/repair.ts';
import { wireLine } from '../../src/core/media/wire_line.ts';
import { mustGet } from '../helpers/assert.ts';
import { magickTestEnv } from '../helpers/magick_test_env.ts';
import { scratchMediaRoot } from '../helpers/media_scratch_root.ts';

const ROOT = scratchMediaRoot('wire_line');
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
const pathOpts: MediaPathOptions = { initialMediaPath: '', maxItemsFolder: null, mediaRoot: ROOT };
const HAVE_MAGICK =
	existsSync(config.media.binaries.magick) || Bun.which(config.media.binaries.magick) !== null;

describe('wireLine', () => {
	test('a DedaloError: its sentence on the wire, its LOG-only message (a path) in the log', () => {
		const logged: string[] = [];
		const log = spyOn(console, 'error').mockImplementation((line: unknown) => {
			logged.push(String(line));
		});
		let line: string;
		try {
			line = wireLine(
				'thumb of test99_test3_1',
				new DedaloError('media.file_not_found', {
					message: `${ROOT}/image/original/x.jpg is gone`,
				}),
			);
		} finally {
			log.mockRestore();
		}
		expect(line).toStartWith('thumb of test99_test3_1: ');
		expect(line).not.toContain(ROOT);
		expect(logged.join('\n')).toContain(`${ROOT}/image/original/x.jpg is gone`);
	});

	test('a plain Error (fs / a binary’s stderr): the internal sentence, never its text', () => {
		const log = spyOn(console, 'error').mockImplementation(() => undefined);
		try {
			const line = wireLine(
				'alternate .webp',
				new Error(`EACCES: permission denied, open '${ROOT}/a'`),
			);
			expect(line).not.toContain(ROOT);
			expect(line).not.toContain('EACCES');
		} finally {
			log.mockRestore();
		}
	});
});

describe('the update_cache door over a corrupt master (RCY-229, outcome)', () => {
	test.if(HAVE_MAGICK)(
		'every error line names the tier, and none carries the media root',
		async () => {
			const image = mustGet(mediaTypeOf('component_image'), 'image');
			const identity = {
				componentTipo: 'test99',
				sectionTipo: 'test3',
				sectionId: 7_229,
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
			writeFileSync(master, 'this is not a jpeg at all');
			const log = spyOn(console, 'error').mockImplementation(() => undefined);
			const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
			let errors: string[];
			try {
				errors = await regenerateMediaDerivatives({
					...identity,
					model: 'component_image',
					items: [{ id: 1, original_normalized_name: 'test99_test3_7229.jpg' }],
					pathOpts,
				});
			} finally {
				log.mockRestore();
				warn.mockRestore();
			}
			expect(errors.length).toBeGreaterThan(0); // precondition: the door did fail
			for (const line of errors) expect(line).not.toContain(ROOT);
		},
	);
	test.if(HAVE_MAGICK)(
		'a per-tier failure (the master copy cannot be written) is a line naming its tier, never the media root',
		async () => {
			const image = mustGet(mediaTypeOf('component_image'), 'image');
			const identity = {
				componentTipo: 'test99',
				sectionTipo: 'test3',
				sectionId: 7_230,
				lang: null,
			};
			// A sound PNG master: repair builds its browser-viewable .jpg copy beside it
			// (healMissingMasterCopies, a VALUE step) — into a folder it may not write.
			const master = buildMediaLocation(
				image,
				identity,
				image.originalQuality,
				'png',
				pathOpts,
			).absolutePath;
			mkdirSync(dirname(master), { recursive: true });
			await runBinary([resolveMagick(), '-size', '40x20', 'xc:green', master], {
				nice: false,
				env: magickTestEnv(),
			});
			chmodSync(dirname(master), 0o555);
			const log = spyOn(console, 'error').mockImplementation(() => undefined);
			const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
			let errors: string[];
			try {
				errors = await regenerateMediaDerivatives({
					...identity,
					model: 'component_image',
					items: [{ id: 1, original_normalized_name: 'test99_test3_7230.png' }],
					pathOpts,
				});
			} finally {
				chmodSync(dirname(master), 0o755);
				log.mockRestore();
				warn.mockRestore();
			}
			const copyLine = `${image.originalQuality}.${image.defaultExtension} of test99_test3_7230: `;
			expect(errors.some((line) => line.startsWith(copyLine))).toBe(true); // precondition
			for (const line of errors) expect(line).not.toContain(ROOT);
		},
	);
});

describe('a media job frame never carries a worker throw’s raw text (RCZ-272)', () => {
	test('an untyped throw naming the media root: a sentence in `errors`, the root nowhere', async () => {
		const manager = new MediaJobManager({ budgets: { media: 1 } });
		const log = spyOn(console, 'error').mockImplementation(() => undefined);
		const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
		try {
			const record = manager.submit(
				'wire_line_probe',
				async () => {
					throw new Error(`ffmpeg: ${ROOT}/av/404/x.mp4: Invalid data found`);
				},
				{ lane: 'media' },
			);
			const deadline = Date.now() + 2000;
			while (manager.status(record.id)?.status !== 'error' && Date.now() < deadline)
				await Bun.sleep(5);
			const frame = mustGet(manager.status(record.id), 'job record');
			expect(frame.status).toBe('error');
			expect(frame.errors.length).toBe(1); // precondition: the failure IS reported
			expect(JSON.stringify(frame.errors)).not.toContain(ROOT);
			expect(JSON.stringify(frame.errors)).not.toContain('Invalid data');
		} finally {
			log.mockRestore();
			warn.mockRestore();
		}
	});
});

describe('an av job’s faststart_error is a fixed sentence (RCZ-121)', () => {
	test('a degraded relocation: the sentence, never the reason (temp path, stderr)', () => {
		const reason = `qt-faststart failed on ${ROOT}/av/404/.tmp-x.mp4: last atom in file was not a moov atom`;
		const line = faststartErrorOf({
			built: `${ROOT}/av/404/x.mp4`,
			faststart: { applied: false, via: 'qt-faststart', error: reason },
		} as Parameters<typeof faststartErrorOf>[0]);
		expect(line).toBe(FASTSTART_DEGRADED_SENTENCE);
		expect(FASTSTART_DEGRADED_SENTENCE).not.toContain('/');
		expect(
			faststartErrorOf({
				built: `${ROOT}/av/404/x.mp4`,
				faststart: { applied: true, via: 'qt-faststart', error: null },
			} as Parameters<typeof faststartErrorOf>[0]),
		).toBeNull();
	});
});

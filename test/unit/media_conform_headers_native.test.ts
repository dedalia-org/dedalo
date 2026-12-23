/**
 * CONFORM_HEADERS NEVER LOSES A STREAM OR A PRESERVED ORIGINAL (RCX-101 / RCY-111).
 *
 * Three measured defects of one door (`tools/versions.ts conformHeadersCore` →
 * `engine/ffmpeg.ts conformHeader`):
 *   1. the MASTER tier was accepted — the only guard was the client hiding the
 *      button — so an archival original was remuxed in place;
 *   2. the remux was `-c:v copy -c:a copy` without `-map 0`: ffmpeg's automatic
 *      selection kept ONE audio stream, so a bilingual interview lost a language;
 *   3. a second conform `rename(2)`d over the earlier `<stem>_untouched.<ext>` —
 *      the only copy of the pre-conform bytes.
 *
 * Outcomes asserted here, on a real ffmpeg (skips where absent; the CI image
 * ships it), in a scratch media root:
 *   A. conform on the master tier → media.unsupported_operation, file untouched;
 *   B. a derived file with TWO audio streams keeps both after the conform;
 *   C. conforming twice keeps the first `_untouched` in deleted/, byte-identical.
 *
 * Mutations recorded at landing: master guard removed → A red; `-map 0`
 * dropped → B red (1 audio stream); the deleted/ move removed → C red (the
 * second conform refuses: `_untouched already exists`).
 */

import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { config } from '../../src/config/config.ts';
import { mediaTypeOf } from '../../src/core/concepts/media.ts';
import * as binaries from '../../src/core/media/engine/binaries.ts';
import { probeStreams } from '../../src/core/media/engine/ffmpeg.ts';
import {
	buildMediaLocation,
	type MediaIdentity,
	type MediaPathOptions,
} from '../../src/core/media/path.ts';
import { conformHeadersCore } from '../../src/core/media/tools/versions.ts';
import { scratchMediaRoot } from '../helpers/media_scratch_root.ts';

const HAVE_FFMPEG =
	existsSync(config.media.binaries.ffmpeg) && existsSync(config.media.binaries.ffprobe);
const ROOT = scratchMediaRoot('conform_headers');
const SPEC = mediaTypeOf('component_av');
if (SPEC === null) throw new Error('component_av media spec missing');
const PATH_OPTS: MediaPathOptions = { mediaRoot: ROOT, initialMediaPath: '', maxItemsFolder: 1000 };
const IDENTITY: MediaIdentity = {
	componentTipo: 'test94',
	sectionTipo: 'test3',
	sectionId: 41,
	lang: null,
};

afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

/** A 1 s clip with one video and TWO audio streams at `path`; `extra` before the output name. */
function twoAudioClip(path: string, extra: string[] = []): void {
	mkdirSync(dirname(path), { recursive: true });
	const run = Bun.spawnSync([
		config.media.binaries.ffmpeg,
		'-loglevel',
		'error',
		'-f',
		'lavfi',
		'-i',
		'testsrc=size=64x48:rate=5',
		'-f',
		'lavfi',
		'-i',
		'sine=frequency=440',
		'-f',
		'lavfi',
		'-i',
		'sine=frequency=880',
		'-t',
		'1',
		'-map',
		'0',
		'-map',
		'1',
		'-map',
		'2',
		'-c:v',
		'libx264',
		'-c:a',
		'aac',
		...extra,
		'-y',
		path,
	]);
	if (run.exitCode !== 0) throw new Error(run.stderr.toString());
}

function audioStreams(streams: { streams: { codec_type?: string }[] } | null): number {
	return (streams?.streams ?? []).filter((stream) => stream.codec_type === 'audio').length;
}

describe('conform_headers (RCX-101)', () => {
	test.if(HAVE_FFMPEG)(
		'A: the master tier is refused and left untouched',
		async () => {
			const master = buildMediaLocation(
				SPEC,
				IDENTITY,
				SPEC.originalQuality,
				'mp4',
				PATH_OPTS,
			).absolutePath;
			twoAudioClip(master);
			const before = readFileSync(master);
			await expect(
				conformHeadersCore(SPEC, IDENTITY, PATH_OPTS, SPEC.originalQuality, 'mp4'),
			).rejects.toMatchObject({ code: 'media.unsupported_operation' });
			expect(readFileSync(master).equals(before)).toBe(true);
			expect(existsSync(master.replace(/\.mp4$/, '_untouched.mp4'))).toBe(false);
		},
		60_000,
	);

	test.if(HAVE_FFMPEG)(
		'B+C: every stream survives, and a second conform keeps the first original in deleted/',
		async () => {
			const tier = buildMediaLocation(
				SPEC,
				IDENTITY,
				SPEC.defaultQuality,
				'mp4',
				PATH_OPTS,
			).absolutePath;
			twoAudioClip(tier);
			const original = readFileSync(tier);
			expect(audioStreams(await probeStreams(tier))).toBe(2);

			await conformHeadersCore(SPEC, IDENTITY, PATH_OPTS, SPEC.defaultQuality, 'mp4');
			expect(audioStreams(await probeStreams(tier))).toBe(2);
			const untouched = tier.replace(/\.mp4$/, '_untouched.mp4');
			expect(readFileSync(untouched).equals(original)).toBe(true);

			await conformHeadersCore(SPEC, IDENTITY, PATH_OPTS, SPEC.defaultQuality, 'mp4');
			expect(audioStreams(await probeStreams(tier))).toBe(2);
			const deletedDir = `${dirname(tier)}/deleted`;
			const kept = readdirSync(deletedDir).filter((name) => name.includes('_untouched_deleted_'));
			expect(kept.length).toBe(1);
			expect(readFileSync(`${deletedDir}/${kept[0]}`).equals(original)).toBe(true);
		},
		60_000,
	);

	/** The tier's file of record `sectionId`, not written yet. */
	const tierOf = (sectionId: number): string =>
		buildMediaLocation(SPEC, { ...IDENTITY, sectionId }, SPEC.defaultQuality, 'mp4', PATH_OPTS)
			.absolutePath;

	test.if(HAVE_FFMPEG)(
		'D: a source with a timecode track conforms, keeping its audio tracks and its timecode (RDA-370)',
		async () => {
			const tier = tierOf(42);
			twoAudioClip(tier, ['-timecode', '10:00:00:00']);
			await conformHeadersCore(
				SPEC,
				{ ...IDENTITY, sectionId: 42 },
				PATH_OPTS,
				SPEC.defaultQuality,
				'mp4',
			);
			expect(audioStreams(await probeStreams(tier))).toBe(2);
			const tags = Bun.spawnSync([
				config.media.binaries.ffprobe,
				...['-v', 'quiet', '-show_entries', 'stream_tags=timecode', '-of', 'csv=p=0', tier],
			]);
			expect(tags.stdout.toString()).toContain('10:00:00:0');
		},
		60_000,
	);

	test.if(HAVE_FFMPEG)(
		'E: every audio track survives the ffmpeg faststart route too — no qt-faststart (RDA-396)',
		async () => {
			const tier = tierOf(43);
			twoAudioClip(tier);
			const route = spyOn(binaries, 'resolveFaststart').mockReturnValue(null);
			try {
				await conformHeadersCore(
					SPEC,
					{ ...IDENTITY, sectionId: 43 },
					PATH_OPTS,
					SPEC.defaultQuality,
					'mp4',
				);
				expect(route).toHaveBeenCalled();
			} finally {
				route.mockRestore();
			}
			expect(audioStreams(await probeStreams(tier))).toBe(2);
		},
		60_000,
	);

	test.if(HAVE_FFMPEG)(
		'F: a remux that fails leaves the earlier `_untouched` where it was',
		async () => {
			const tier = tierOf(44);
			mkdirSync(dirname(tier), { recursive: true });
			writeFileSync(tier, 'not a video');
			const untouched = tier.replace(/\.mp4$/, '_untouched.mp4');
			writeFileSync(untouched, 'the preserved original');
			await expect(
				conformHeadersCore(
					SPEC,
					{ ...IDENTITY, sectionId: 44 },
					PATH_OPTS,
					SPEC.defaultQuality,
					'mp4',
				),
			).rejects.toThrow();
			expect(readFileSync(untouched, 'utf8')).toBe('the preserved original');
		},
	);
});

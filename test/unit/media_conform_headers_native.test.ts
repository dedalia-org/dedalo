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
import { basename, dirname } from 'node:path';
import { config } from '../../src/config/config.ts';
import { mediaTypeOf } from '../../src/core/concepts/media.ts';
import { encodeAvQuality, probeAvSource } from '../../src/core/media/av_versions.ts';
import * as binaries from '../../src/core/media/engine/binaries.ts';
import { audioTracksOf, extractAudio, probeStreams } from '../../src/core/media/engine/ffmpeg.ts';
import {
	removeSectionMediaFiles,
	restoreDeletedSectionMediaFiles,
} from '../../src/core/media/file_ops.ts';
import { stagingDir } from '../../src/core/media/ingest/add_file.ts';
import { processUploadedFile } from '../../src/core/media/ingest/process_uploaded_file.ts';
import {
	buildMediaLocation,
	type MediaIdentity,
	type MediaPathOptions,
} from '../../src/core/media/path.ts';
import { conformHeadersCore, deleteAndResyncCore } from '../../src/core/media/tools/versions.ts';
import { runWithRequestLangs } from '../../src/core/resolve/request_lang.ts';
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

/** The mean level, in dB, of a narrow band around `hertz` in the audio of `path`. */
function bandLevel(path: string, hertz: number): number {
	const run = Bun.spawnSync([
		config.media.binaries.ffmpeg,
		...['-hide_banner', '-i', path, '-vn', '-af'],
		`bandpass=f=${hertz}:width_type=h:w=20,bandpass=f=${hertz}:width_type=h:w=20,volumedetect`,
		...['-f', 'null', '-'],
	]);
	return Number(/mean_volume: (-?[\d.]+) dB/.exec(run.stderr.toString())?.[1]);
}

describe('what people hear carries every microphone (RDA-772)', () => {
	const tierPath = (sectionId: number, quality: string) =>
		buildMediaLocation(SPEC, { ...IDENTITY, sectionId }, quality, 'mp4', PATH_OPTS).absolutePath;
	const build = async (sectionId: number, extra: string[]) => {
		const master = tierPath(sectionId, SPEC.originalQuality);
		twoAudioClip(master, extra);
		const identity = { ...IDENTITY, sectionId };
		for (const quality of [SPEC.defaultQuality, 'audio']) {
			await encodeAvQuality(
				SPEC,
				identity,
				PATH_OPTS,
				quality,
				master,
				await probeAvSource(master),
			);
		}
		const speech = `${dirname(master)}/speech_${sectionId}.wav`;
		await extractAudio(master, speech, 'audio_tr');
		return [tierPath(sectionId, SPEC.defaultQuality), tierPath(sectionId, 'audio'), speech];
	};

	test.if(HAVE_FFMPEG)(
		'two tracks, one tone each: both are in the web, audio and speech versions',
		async () => {
			for (const file of await build(48, [])) {
				const [first, second] = [bandLevel(file, 440), bandLevel(file, 880)];
				expect({ file, apart: Math.abs(first - second) < 6 }).toEqual({ file, apart: true });
				expect(audioStreams(await probeStreams(file))).toBe(1);
			}
		},
		60_000,
	);

	test.if(HAVE_FFMPEG)(
		'a track declared in another language is not mixed over the first',
		async () => {
			const warned = spyOn(console, 'warn').mockImplementation(() => {});
			try {
				const languages = ['-metadata:s:a:0', 'language=spa', '-metadata:s:a:1', 'language=eng'];
				for (const file of await build(49, languages)) {
					expect(bandLevel(file, 440) - bandLevel(file, 880)).toBeGreaterThan(20);
				}
				expect(warned.mock.calls.join(' ')).toContain('audio_tracks_left_in_original');
			} finally {
				warned.mockRestore();
			}
		},
		60_000,
	);
});

/**
 * The clip with its LAST audio track turned into one no decoder reads: the sample entry of
 * that track becomes `apac`, as a phone's spatial-audio track (RDA-920), or `format`.
 */
function undecodableSecondTrack(path: string, format = 'apac'): void {
	twoAudioClip(path);
	spoilLastAudioTrack(path, format);
}

/** The same with ONE audio track: nothing the decoder can read is left. */
function undecodableOnlyTrack(path: string, format: string): void {
	twoAudioClip(path, ['-map', '-2']);
	spoilLastAudioTrack(path, format);
}

function spoilLastAudioTrack(path: string, format: string): void {
	const bytes = readFileSync(path);
	// the entry of the sample table, never the same four letters inside the picture's data
	const entry = bytes.lastIndexOf('mp4a', bytes.lastIndexOf('stsd') + 24);
	expect(entry).toBeGreaterThan(bytes.lastIndexOf('stsd'));
	bytes.write(format, entry, 'latin1');
	bytes.write('free', bytes.indexOf('esds', entry), 'latin1'); // it names the codec again
	writeFileSync(path, bytes);
}

describe('a track no decoder reads is left out, not fatal (RDA-920)', () => {
	test.if(HAVE_FFMPEG)(
		'the web, audio and speech versions carry the track that can be decoded',
		async () => {
			const warned = spyOn(console, 'warn').mockImplementation(() => {});
			try {
				const original = buildMediaLocation(
					SPEC,
					{ ...IDENTITY, sectionId: 50 },
					SPEC.originalQuality,
					'mov',
					PATH_OPTS,
				).absolutePath;
				undecodableSecondTrack(original);
				expect(await audioTracksOf(original)).toEqual({
					tracks: [0],
					left: 0,
					language: '',
					undecodable: 1,
				});
				for (const quality of [SPEC.defaultQuality, 'audio']) {
					await encodeAvQuality(
						SPEC,
						{ ...IDENTITY, sectionId: 50 },
						PATH_OPTS,
						quality,
						original,
						await probeAvSource(original),
					);
				}
				const speech = `${dirname(original)}/speech_50.wav`;
				await extractAudio(original, speech, 'audio_tr');
				const built = [SPEC.defaultQuality, 'audio'].map(
					(quality) =>
						buildMediaLocation(SPEC, { ...IDENTITY, sectionId: 50 }, quality, 'mp4', PATH_OPTS)
							.absolutePath,
				);
				for (const file of [...built, speech]) {
					expect(audioStreams(await probeStreams(file))).toBe(1);
					expect(bandLevel(file, 440) - bandLevel(file, 880)).toBeGreaterThan(20);
				}
				expect(warned.mock.calls.join(' ')).toContain('audio_tracks_without_decoder');
			} finally {
				warned.mockRestore();
			}
		},
		60_000,
	);

	test.if(HAVE_FFMPEG)(
		'a codec ffmpeg can NAME but not decode is left out too (its own table says so)',
		async () => {
			const original = buildMediaLocation(
				SPEC,
				{ ...IDENTITY, sectionId: 52 },
				SPEC.originalQuality,
				'mov',
				PATH_OPTS,
			).absolutePath;
			undecodableSecondTrack(original, 'mhm1');
			const named = (await probeStreams(original))?.streams.map((stream) => stream.codec_name);
			expect(named, 'the situation: a named codec').toContain('mpegh_3d_audio');
			expect(await audioTracksOf(original)).toMatchObject({ tracks: [0], undecodable: 1 });
		},
		60_000,
	);

	for (const [sectionId, format] of [
		[53, 'apac'], // a codec ffmpeg cannot name
		[54, 'mhm1'], // one it names and cannot decode
	] as const) {
		test.if(HAVE_FFMPEG)(
			`a film whose ONLY sound is '${format}' gets a silent version; sound alone is refused with the reason`,
			async () => {
				const warned = spyOn(console, 'warn').mockImplementation(() => {});
				try {
					const identity = { ...IDENTITY, sectionId };
					const place = (quality: string, extension: string) =>
						buildMediaLocation(SPEC, identity, quality, extension, PATH_OPTS).absolutePath;
					const original = place(SPEC.originalQuality, 'mov');
					undecodableOnlyTrack(original, format);
					const profile = await probeAvSource(original);
					const encode = (quality: string) =>
						encodeAvQuality(SPEC, identity, PATH_OPTS, quality, original, profile);
					expect(await encode(SPEC.defaultQuality)).toHaveProperty('built');
					const web = (await probeStreams(place(SPEC.defaultQuality, 'mp4')))?.streams ?? [];
					expect(web.map((stream) => stream.codec_type)).toEqual(['video']);
					expect(await encode('audio')).toEqual({ skipped: 'no_audio_stream' });
					const speech = `${dirname(original)}/speech_${sectionId}.wav`;
					await expect(extractAudio(original, speech, 'audio_tr')).rejects.toMatchObject({
						code: 'media.unsupported_operation',
					});
					expect(existsSync(speech)).toBe(false);
				} finally {
					warned.mockRestore();
				}
			},
			60_000,
		);
	}

	test.if(HAVE_FFMPEG)(
		'the upload tells the curator that the sound stays only in the original (M-1)',
		async () => {
			const staging = stagingDir(1, 'silent', ROOT);
			undecodableOnlyTrack(`${staging}/film.mov`, 'apac');
			undecodableSecondTrack(`${staging}/phone.mov`);
			const upload = async (sectionId: number, tmpName: string) => {
				const identity = { ...IDENTITY, sectionId };
				const staged = { userId: 1, keyDir: 'silent', tmpName, extension: 'mov' };
				const done = await processUploadedFile({
					spec: SPEC,
					identity,
					pathOpts: PATH_OPTS,
					...staged,
				});
				done.releaseBuildClaim?.(); // the transcode is not started here
				expect(done.derivativeErrors, 'the poster frame is made').toEqual([]);
				return done.notices;
			};
			await runWithRequestLangs({ applicationLang: 'lg-spa', dataLang: 'lg-spa' }, async () => {
				expect(await upload(55, 'film.mov')).toEqual([
					'El sonido de esta grabación está en un formato que este servidor no puede decodificar. Sus versiones web solo tienen imagen; el sonido se conserva en el archivo original.',
				]);
				expect(await upload(56, 'phone.mov'), 'one track is left to hear').toEqual([]);
			});
		},
		60_000,
	);

	test.if(HAVE_FFMPEG)(
		'conforming an .mp4 that would lose the track is refused with a reason, the file kept',
		async () => {
			const identity = { ...IDENTITY, sectionId: 51 };
			const tier = buildMediaLocation(
				SPEC,
				identity,
				SPEC.defaultQuality,
				'mp4',
				PATH_OPTS,
			).absolutePath;
			undecodableSecondTrack(tier);
			const before = readFileSync(tier);
			await expect(
				conformHeadersCore(SPEC, identity, PATH_OPTS, SPEC.defaultQuality, 'mp4'),
			).rejects.toMatchObject({ code: 'media.unsupported_operation' });
			expect(readFileSync(tier).equals(before)).toBe(true);
		},
		60_000,
	);
});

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

	test.if(HAVE_FFMPEG)(
		'the pre-conform copy goes with its tier and with its record, and comes back with it (RDA-688)',
		async () => {
			const identity = { ...IDENTITY, sectionId: 47 };
			const tier = tierOf(47);
			const live = () => readdirSync(dirname(tier)).filter((name) => /_47[_.]/.test(name));
			const media = { [IDENTITY.componentTipo]: [{ id: 1 }] };
			const conformed = async () => {
				twoAudioClip(tier);
				await conformHeadersCore(SPEC, identity, PATH_OPTS, SPEC.defaultQuality, 'mp4');
				expect(live().sort()).toEqual([
					basename(tier),
					basename(tier).replace('.mp4', '_untouched.mp4'),
				]);
			};
			// the tier is deleted
			await conformed();
			await deleteAndResyncCore(SPEC, identity, PATH_OPTS, SPEC.defaultQuality, null);
			expect(live()).toEqual([]);
			// the record is deleted, and undeleted
			await conformed();
			const options = { mediaRoot: ROOT };
			await removeSectionMediaFiles(IDENTITY.sectionTipo, 47, media, options);
			expect(live()).toEqual([]);
			await restoreDeletedSectionMediaFiles(IDENTITY.sectionTipo, 47, media, options);
			expect(live().length).toBe(2);
			// the tier is built again from the original
			const master = buildMediaLocation(SPEC, identity, SPEC.originalQuality, 'mp4', PATH_OPTS);
			twoAudioClip(master.absolutePath);
			await encodeAvQuality(SPEC, identity, PATH_OPTS, SPEC.defaultQuality, master.absolutePath, {
				...(await probeAvSource(master.absolutePath)),
			});
			expect(live()).toEqual([basename(tier)]);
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

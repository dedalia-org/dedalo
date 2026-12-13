/**
 * Tier-1 backlog gate — the media ARGV BUILDERS (coverage plan §4.1.9: "argv
 * builders are exactly where a shell-injection or wrong-flag regression hides").
 * The binary-dependent runners around them stay exempt (§5.2: they need ffmpeg +
 * ImageMagick and mutate the real media tree); this file spawns nothing.
 *
 * Two claims are gated per builder:
 *  1. the exact flag vector — a wrong flag is a SILENT quality/data change on
 *     every derivative rebuilt afterwards (e.g. `-ac 1` on the `audio` quality
 *     would fold a stereo interview to mono; a lost `-vn` would re-encode video
 *     into an audio file; a lost `-vcodec copy` in the fragment builder would
 *     RE-ENCODE the cut instead of stream-copying it);
 *  2. shell safety — every operator-supplied path stays exactly ONE argv element,
 *     verbatim. Dédalo media filenames come from user-supplied originals; the
 *     day a builder returns a joined command string, a filename containing
 *     `; rm -rf` is a remote command execution.
 *
 * Pure: no spawn, no filesystem, no DB.
 */

import { describe, expect, test } from 'bun:test';
import { config } from '../../src/config/config.ts';
import {
	buildAudioArgv,
	buildAudioTrArgv,
	buildFaststartArgv,
	buildFragmentArgv,
} from '../../src/core/media/engine/ffmpeg.ts';
import { buildPdfInfoArgv, cleanUtf8 } from '../../src/core/media/engine/pdf.ts';

/** A hostile-but-legal media path: spaces, a shell separator, quotes, a glob. */
const NASTY = '/media/rsc/a b; rm -rf ~ \'"*.mp4';

describe('ffmpeg argv builders (§4.1.9)', () => {
	test('buildAudioArgv: stereo 44.1 kHz 128k, video DROPPED, codec injected', () => {
		expect(buildAudioArgv('/in.mp4', '/out.mp3', 'libmp3lame')).toEqual([
			config.media.binaries.ffmpeg,
			'-i',
			'/in.mp4',
			'-vn',
			'-acodec',
			'libmp3lame',
			'-ar',
			'44100',
			'-ab',
			'128k',
			'-ac',
			'2',
			// Logging only, bytes unchanged: a failed extraction reports its error line.
			'-loglevel',
			'error',
			'/out.mp3',
		]);
	});

	test('buildAudioTrArgv: 16 kHz MONO with the highpass+loudnorm chain (recogniser input)', () => {
		expect(buildAudioTrArgv('/in.mp4', '/out.wav')).toEqual([
			config.media.binaries.ffmpeg,
			'-i',
			'/in.mp4',
			'-vn',
			'-af',
			'highpass=f=80,loudnorm=I=-16:TP=-1.5:LRA=11',
			'-ar',
			'16000',
			'-ac',
			'1',
			'-loglevel', // logging only: no metadata banner on stderr (RCY-019)
			'error',
			'/out.wav',
		]);
	});

	test('buildFaststartArgv: <qt-faststart> <src> <dst>, in that order', () => {
		// The binary is passed IN (the caller resolves qt-faststart and picks the
		// route); the builder only fixes the ORDER of the three elements.
		expect(buildFaststartArgv(config.media.binaries.qtFaststart, '/a.mp4', '/b.mp4')).toEqual([
			config.media.binaries.qtFaststart,
			'/a.mp4',
			'/b.mp4',
		]);
	});

	test('buildFragmentArgv: -ss BEFORE -i (fast seek), stream COPY, -y overwrite', () => {
		expect(buildFragmentArgv('/in.mp4', '/out.mp4', '00:00:10.500', 12.25)).toEqual([
			config.media.binaries.ffmpeg,
			'-ss',
			'00:00:10.500',
			'-i',
			'/in.mp4',
			'-t',
			'12.25',
			'-vcodec',
			'copy',
			'-acodec',
			'copy',
			'-loglevel', // logging only: no metadata banner on stderr (RCY-019)
			'error',
			'-y',
			'/out.mp4',
		]);
	});

	test('every operator-supplied path stays ONE verbatim argv element (no shell string)', () => {
		for (const argv of [
			buildAudioArgv(NASTY, NASTY, 'aac'),
			buildAudioTrArgv(NASTY, NASTY),
			buildFaststartArgv(config.media.binaries.qtFaststart, NASTY, NASTY),
			buildFragmentArgv(NASTY, NASTY, '0', 1),
			buildPdfInfoArgv(NASTY),
		]) {
			expect(Array.isArray(argv)).toBe(true);
			expect(argv.filter((part) => part === NASTY).length).toBeGreaterThan(0);
			// Nothing may EMBED the path inside a larger token (that is the injection).
			for (const part of argv) {
				if (part !== NASTY) expect(part.includes('rm -rf')).toBe(false);
			}
		}
	});
});

describe('pdf helpers (§4.1.9)', () => {
	test('buildPdfInfoArgv: the configured pdfinfo binary plus the source, nothing else', () => {
		expect(buildPdfInfoArgv('/doc.pdf')).toEqual([config.media.binaries.pdfinfo, '/doc.pdf']);
	});

	test('cleanUtf8 strips control chars and U+FFFD but KEEPS tab/newline/CR and text', () => {
		expect(cleanUtf8('a\u0000b\u001fc\u007fd\u009ee\ufffdf')).toBe('abcdef');
		expect(cleanUtf8('line1\r\nline2\tend')).toBe('line1\r\nline2\tend');
		// Non-ASCII text is content, not noise: accented + non-Latin must survive.
		expect(cleanUtf8('Català — Ελληνικά नेपाली')).toBe('Català — Ελληνικά नेपाली');
		expect(cleanUtf8('')).toBe('');
	});
});

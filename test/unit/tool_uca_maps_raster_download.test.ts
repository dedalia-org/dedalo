/**
 * tool_uca_maps — `raster_download`: the map image as jpg/gif/webp
 * (ImageMagick) or GeoTIFF (GDAL). The capture arrives staged under its own
 * key_dir and is deleted whatever the outcome. The caller faults are refused
 * before any binary; the GeoTIFF's corners are the EPSG:3857 metres sent in
 * `bounds`, never v6's degrees read as metres.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	truncateSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';
import { config } from '../../src/config/config.ts';
import { converterAdmission } from '../../src/core/media/engine/admission.ts';
import { identifyAvailable } from '../../src/core/media/engine/binaries.ts';
import { runBinary } from '../../src/core/media/engine/spawn.ts';
import type { ToolResponse } from '../../src/core/tools/module.ts';
import { MAP_IMAGE_KEY_DIR } from '../../tools/tool_uca_maps/js/upload_formats.js';
import {
	MAX_DOWNLOAD_BYTES,
	readFileBase64,
	resolveMagickBinary,
	withScratchDir,
} from '../../tools/tool_uca_maps/server/gdal.ts';
import {
	copyCaptureChecked,
	MAX_CAPTURE_BYTES,
	MAX_CAPTURE_PIXELS,
	pngDimensions,
	rasterDownload,
} from '../../tools/tool_uca_maps/server/raster_download.ts';
import { ORPHAN_UPLOAD_AGE_MS } from '../../tools/tool_uca_maps/server/staged_upload.ts';
import {
	contextOf,
	dataOf,
	expectCode,
	failureOf,
	haveGdal,
	loadAction,
	refusal,
	stageFile,
	stagingOf,
	sweptStaging,
} from './fixtures/tool_uca_maps/helpers.ts';

const HAVE_MAGICK = identifyAvailable();
const HAVE_GDAL = haveGdal('gdal_translate');

/** A real 4x4 red PNG: GDAL's GTiff writer was measured to fail silently on a
 * 1x1 RGBA source, and 4x4 is the smallest that works. */
const SAMPLE_PNG_BASE64 =
	'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAEAQMAAACTPww9AAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGUExURf8AAP///0EdNBEAAAABYktHRAH/Ai3eAAAAB3RJTUUH6gkDCRIfnoMZcgAAAAtJREFUCNdjYIAAAAAIAAEvIN0xAAAAJXRFWHRkYXRlOmNyZWF0ZQAyMDI2LTA5LTAzVDA5OjE4OjMxKzAwOjAw9NKM1gAAACV0RVh0ZGF0ZTptb2RpZnkAMjAyNi0wOS0wM1QwOToxODozMSswMDowMIWPNGoAAAAodEVYdGRhdGU6dGltZXN0YW1wADIwMjYtMDktMDNUMDk6MTg6MzErMDA6MDDSmhW1AAAAAElFTkSuQmCC';

/** A 16x16 red PNG whose top-left 8x8 block is transparent black: a jpg not
 * flattened onto white shows the black. */
const TRANSPARENT_CORNER_PNG_BASE64 =
	'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAKElEQVQ4y2NkIAD+MzD8xyfPRMgAQmDUgMFgACOheB78Xhg1gAoGAAAd1gQbP24IDAAAAABJRU5ErkJggg==';

/** A real, non-degenerate Web Mercator meter bounding box (roughly Cádiz). */
const SAMPLE_BOUNDS = { west: -692000, north: 4322000, east: -690000, south: 4320000 };

/** contextOf's caller; only the capture key_dir is swept, never the rest of its staging. */
const CAPTURES = sweptStaging(-1, MAP_IMAGE_KEY_DIR);

async function download(options: Record<string, unknown>): Promise<ToolResponse> {
	return (await loadAction('raster_download')).handler(contextOf(options));
}

/** `base64` staged as the client's capture: the `file_data` the action takes. */
function staged(base64: string): { key_dir: string; tmp_name: string } {
	const tmp_name = `capture_${crypto.randomUUID()}.png`;
	stageFile(-1, tmp_name, Buffer.from(base64, 'base64'), MAP_IMAGE_KEY_DIR);
	return { key_dir: MAP_IMAGE_KEY_DIR, tmp_name };
}

/** The 24 bytes a PNG opens with, declaring `width` x `height`: all the
 * capture check reads, so the rest need not exist. */
function pngHeader(width: number, height: number): Uint8Array {
	const header = new Uint8Array(33);
	header.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13], 0);
	header.set(
		[...'IHDR'].map((char) => char.charCodeAt(0)),
		12,
	);
	const view = new DataView(header.buffer);
	view.setUint32(16, width);
	view.setUint32(20, height);
	header.set([8, 6, 0, 0, 0], 24);
	return header;
}

describe('tool_uca_maps raster_download — the capture and the answer are bounded (no binary needed)', () => {
	test('pngDimensions reads the size a PNG declares, and nothing from what is not one', () => {
		expect(pngDimensions(pngHeader(1920, 1080))).toEqual({ width: 1920, height: 1080 });
		expect(pngDimensions(new Uint8Array(Buffer.from(SAMPLE_PNG_BASE64, 'base64')))).toEqual({
			width: 4,
			height: 4,
		});
		expect(pngDimensions(new Uint8Array(Buffer.from('GIF89a' + 'x'.repeat(30))))).toBeNull();
		expect(pngDimensions(pngHeader(1, 1).subarray(0, 20))).toBeNull();
	});

	test('a capture heavier than the limit is refused before it is copied, and released', async () => {
		const file_data = staged(SAMPLE_PNG_BASE64);
		const path = resolve(CAPTURES, file_data.tmp_name);
		truncateSync(path, MAX_CAPTURE_BYTES + 1);
		await refusal(download({ format: 'jpg', file_data }), 'media.too_large', 'map_image_too_large');
		expect(existsSync(path)).toBe(false);
	});

	test('a small PNG declaring more pixels than a screen holds is refused in every format', async () => {
		const side = Math.ceil(Math.sqrt(MAX_CAPTURE_PIXELS)) + 1;
		for (const format of ['jpg', 'gif', 'webp', 'geotiff']) {
			const file_data = staged(Buffer.from(pngHeader(side, side)).toString('base64'));
			await refusal(
				download({ format, file_data, bounds: SAMPLE_BOUNDS }),
				'media.too_large',
				'map_image_too_large',
			);
		}
	});

	test('a sequence posing as the capture is refused in every format before any conversion', async () => {
		const sequence = gifOfFrames(3);
		for (const format of ['jpg', 'gif', 'webp', 'geotiff']) {
			await expect(
				download({ format, file_data: staged(sequence), bounds: SAMPLE_BOUNDS }),
			).rejects.toMatchObject({
				code: 'request.invalid_options',
				message: expect.stringMatching(/not a PNG/),
			});
		}
	});

	test('the copy converted is the copy checked: a staged file changed after the first check is refused', async () => {
		await withScratchDir(async (dir) => {
			const source = join(dir, 'staged.png');
			const dest = join(dir, 'uca_maps_map.png');
			// re-uploaded past the limit, its header still a small PNG's
			writeFileSync(source, pngHeader(4, 4));
			truncateSync(source, MAX_CAPTURE_BYTES + 1);
			await refusal(copyCaptureChecked(source, dest), 'media.too_large', 'map_image_too_large');
			expect(existsSync(dest)).toBe(false);

			// re-uploaded as something that is no PNG
			writeFileSync(source, gifOfFrames(3), 'base64');
			await expect(copyCaptureChecked(source, dest)).rejects.toMatchObject({
				code: 'request.invalid_options',
			});
			expect(existsSync(dest)).toBe(false);

			// re-uploaded declaring more pixels than a screen holds
			const side = Math.ceil(Math.sqrt(MAX_CAPTURE_PIXELS)) + 1;
			writeFileSync(source, pngHeader(side, side));
			await refusal(copyCaptureChecked(source, dest), 'media.too_large', 'map_image_too_large');
			expect(existsSync(dest)).toBe(false);

			// control: a capture within the bounds is copied byte for byte
			const png = Buffer.from(SAMPLE_PNG_BASE64, 'base64');
			writeFileSync(source, png);
			await copyCaptureChecked(source, dest);
			expect(readFileSync(dest).equals(png)).toBe(true);
		});
		// and the action converts that copy: the staged file is never copied unread.
		// A swap between the two reads cannot be timed from a test, so the call is pinned
		const action = readFileSync(
			resolve(import.meta.dir, '../../tools/tool_uca_maps/server/raster_download.ts'),
			'utf-8',
		);
		const body = action.slice(action.indexOf('export async function rasterDownload('));
		expect(body).toContain('await copyCaptureChecked(capture.path, inputFile);');
		expect(body).not.toContain('Bun.file(capture.path)');
	});

	test('the bounds keep room for what they were sized for: an 8K screen, a 4K GeoTIFF', () => {
		expect(MAX_CAPTURE_PIXELS).toBeGreaterThanOrEqual(7680 * 4320);
		expect(MAX_CAPTURE_BYTES).toBeGreaterThanOrEqual(32 * 1024 * 1024);
		expect(MAX_DOWNLOAD_BYTES).toBeGreaterThanOrEqual(32 * 1024 * 1024);
	});

	test('a generated file heavier than the download limit is refused, never read', async () => {
		await withScratchDir(async (dir) => {
			const big = join(dir, 'big.tif');
			writeFileSync(big, '');
			truncateSync(big, MAX_DOWNLOAD_BYTES + 1);
			await refusal(readFileBase64(big), 'media.too_large', 'download_too_large');

			const small = join(dir, 'small.tif');
			writeFileSync(small, 'tif');
			expect(await readFileBase64(small)).toBe(Buffer.from('tif').toString('base64'));
		});
	});
});

describe('tool_uca_maps raster_download — caller-fault validation (no binary needed)', () => {
	// a key every object inherits is no format: the format table is read by own keys only
	test.each(['bmp', 'toString', 'constructor', '__proto__'])(
		"an unsupported format ('%s') is refused",
		async (format) => {
			await expect(
				download({ format, file_data: staged(SAMPLE_PNG_BASE64) }),
			).rejects.toMatchObject({
				code: 'request.invalid_options',
				message: expect.stringMatching(/^Unsupported raster format/),
			});
		},
	);

	// the action deletes what it reads: a file staged for anything else is never named
	test('a capture not staged under its own key_dir is refused, and left in place', async () => {
		stageFile(-1, 'other.png', 'x', 'image');
		const other = resolve(stagingOf(-1), 'image', 'other.png');
		try {
			for (const file_data of [undefined, { key_dir: 'image', tmp_name: 'other.png' }]) {
				await expect(download({ format: 'jpg', file_data })).rejects.toThrow(
					/must be staged under 'uca_maps_map_image'/,
				);
			}
			expect(existsSync(other)).toBe(true);
		} finally {
			rmSync(other, { force: true });
		}
	});

	test('a capture with no tmp_name, or one never staged, is refused', async () => {
		const call = (tmp_name: string) =>
			download({ format: 'jpg', file_data: { key_dir: MAP_IMAGE_KEY_DIR, tmp_name } });
		await expect(call('')).rejects.toThrow(/Missing staged file/);
		expectCode(await failureOf(call('never_staged.png')), 'tool.target_not_found');
	});

	// a request lost after its upload never reaches the handler that deletes the capture
	test("the next download sweeps the caller's captures over an hour old, and nothing else", async () => {
		const past = (Date.now() - ORPHAN_UPLOAD_AGE_MS - 60_000) / 1000;
		const stale = staged(SAMPLE_PNG_BASE64);
		utimesSync(resolve(CAPTURES, stale.tmp_name), past, past);
		const recent = staged(SAMPLE_PNG_BASE64);
		stageFile(-1, 'old_other.png', 'x', 'image');
		const other = resolve(stagingOf(-1), 'image', 'old_other.png');
		utimesSync(other, past, past);
		try {
			await expect(
				download({ format: 'bmp', file_data: staged(SAMPLE_PNG_BASE64) }),
			).rejects.toThrow(/Unsupported raster format/);
			expect(existsSync(resolve(CAPTURES, stale.tmp_name))).toBe(false);
			expect(existsSync(resolve(CAPTURES, recent.tmp_name))).toBe(true);
			expect(existsSync(other)).toBe(true);
		} finally {
			rmSync(other, { force: true });
		}
	});

	test('a refused request still deletes its staged capture', async () => {
		const file_data = staged(SAMPLE_PNG_BASE64);
		await expect(download({ format: 'bmp', file_data })).rejects.toThrow(
			/Unsupported raster format/,
		);
		expect(existsSync(resolve(CAPTURES, file_data.tmp_name))).toBe(false);
	});

	test('geotiff without bounds is refused', async () => {
		await expect(
			download({ format: 'geotiff', file_data: staged(SAMPLE_PNG_BASE64) }),
		).rejects.toThrow(/Missing bounds/);
	});

	test.each([
		['a string', 'nope'],
		['Infinity', Number.POSITIVE_INFINITY],
		['-Infinity', Number.NEGATIVE_INFINITY],
		['NaN', Number.NaN],
		['null', null],
		['absent', undefined],
	])('geotiff with a west bound that is %s is refused', async (_, west) => {
		const error = await failureOf(
			download({
				format: 'geotiff',
				file_data: staged(SAMPLE_PNG_BASE64),
				bounds: { ...(west === undefined ? {} : { west }), north: 1, east: 2, south: 0 },
			}),
		);
		expectCode(error, 'request.invalid_options');
		expect(error.message).toBe('bounds.west must be a finite number');
	});

	test('a non-string file_name is refused', async () => {
		await expect(
			download({ format: 'jpg', file_data: staged(SAMPLE_PNG_BASE64), file_name: 42 }),
		).rejects.toThrow(/file_name must be a string/);
	});

	test('a file_name with nothing usable in it is refused, never quietly renamed', async () => {
		for (const file_name of ['', '   ', '/\\', '...']) {
			await expect(
				download({ format: 'jpg', file_data: staged(SAMPLE_PNG_BASE64), file_name }),
			).rejects.toThrow(/file_name has no usable characters/);
		}
	});

	test.each([
		['west>=east', { west: 10, north: 5, east: 0, south: 0 }],
		['south>=north', { west: 0, north: 5, east: 10, south: 5 }],
	])('geotiff with a degenerate box (%s) is refused', async (_, bounds) => {
		await expect(
			download({ format: 'geotiff', file_data: staged(SAMPLE_PNG_BASE64), bounds }),
		).rejects.toThrow(/degenerate/);
	});
});

describe.skipIf(!HAVE_MAGICK)(
	'tool_uca_maps raster_download — real ImageMagick conversion (needs ImageMagick)',
	() => {
		test('jpg: flattened onto white, envelope v2, no result mirror', async () => {
			const file_data = staged(TRANSPARENT_CORNER_PNG_BASE64);
			const response: ToolResponse = await download({ format: 'jpg', file_data });

			const data = dataOf(response);
			expect('result' in response).toBe(false); // forbidden PHP-era mirror key
			// the capture is one download's: core keeps a completed staged file forever
			expect(existsSync(resolve(CAPTURES, file_data.tmp_name))).toBe(false);

			expect(data.filename).toBe('map.jpg');
			expect(data.mime).toBe('image/jpeg');
			const bytes = Buffer.from(data.content_base64 as string, 'base64');
			// JPEG magic bytes (SOI marker).
			expect(bytes.subarray(0, 2).toString('hex')).toBe('ffd8');

			const corner = await withScratchDir(async (dir) => {
				const jpg = join(dir, 'map.jpg');
				await Bun.write(jpg, bytes);
				const channel = (c: string) => `%[fx:int(255*p{0,0}.${c})]`;
				const read = await runBinary(
					[resolveMagickBinary(), jpg, '-format', ['r', 'g', 'b'].map(channel).join(' '), 'info:'],
					{ timeoutMs: 10_000 },
				);
				expect(read.ok).toBe(true);
				return read.stdout.trim().split(' ').map(Number);
			});
			expect(corner).toHaveLength(3);
			for (const value of corner) expect(value).toBeGreaterThan(245);
		});

		test("jpg: the user's own file_name is honoured, sanitized here and not trusted", async () => {
			const response: ToolResponse = await download({
				format: 'jpg',
				file_data: staged(SAMPLE_PNG_BASE64),
				// A traversal attempt AND a name the user could plausibly type.
				file_name: '../../Necrópolis de Cádiz',
			});

			const data = dataOf(response);
			// Separators gone, no basename reduction, extension appended once.
			expect(data.filename).toBe('Necrópolis de Cádiz.jpg');
		});

		test('gif and webp: real conversions, each in its own format', async () => {
			for (const [format, filename, mime, magic] of [
				['gif', 'map.gif', 'image/gif', [[0, 'GIF8']]],
				[
					'webp',
					'map.webp',
					'image/webp',
					[
						[0, 'RIFF'],
						[8, 'WEBP'],
					],
				],
			] as const) {
				const response: ToolResponse = await download({
					format,
					file_data: staged(SAMPLE_PNG_BASE64),
				});
				const data = dataOf(response);
				expect(data.filename).toBe(filename);
				expect(data.mime).toBe(mime);
				const bytes = Buffer.from(data.content_base64 as string, 'base64');
				for (const [offset, text] of magic) {
					expect(bytes.subarray(offset, offset + 4).toString('latin1')).toBe(text);
				}
			}
		});
	},
);

/** A real red RGB PNG of `width` x `height`, written here: the system's own
 * ImageMagick policy may cap the width this gate needs to cross. Base64. */
async function realPng(width: number, height: number): Promise<string> {
	const chunk = (type: string, data: Uint8Array): Buffer => {
		const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
		const out = Buffer.alloc(body.length + 8);
		out.writeUInt32BE(data.length, 0);
		body.copy(out, 4);
		out.writeUInt32BE(Bun.hash.crc32(body), body.length + 4);
		return out;
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr.set([8, 2, 0, 0, 0], 8);
	const row = Buffer.alloc(1 + width * 3);
	for (let x = 0; x < width; x++) row[1 + x * 3] = 0xff;
	const raw = Buffer.concat(Array.from({ length: height }, () => row));
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk('IHDR', ihdr),
		chunk('IDAT', deflateSync(raw)),
		chunk('IEND', new Uint8Array(0)),
	]).toString('base64');
}

/** A GIF89a of `frames` 1x1 scenes, built by hand: a sequence posing as the
 * capture, which the PNG signature check refuses before any conversion. */
function gifOfFrames(frames: number): string {
	const header = [
		0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0x80, 0, 0, 0, 0, 0, 0xff, 0xff, 0xff,
	];
	const frame = [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0x02, 0x02, 0x44, 0x01, 0x00];
	const bytes: number[] = [...header];
	for (let i = 0; i < frames; i++) bytes.push(...frame);
	bytes.push(0x3b);
	return Buffer.from(bytes).toString('base64');
}

describe.skipIf(!HAVE_MAGICK)(
	'tool_uca_maps raster_download — the install operating limits (needs ImageMagick)',
	() => {
		// The policy's ceiling lets far wider images through than the operating
		// default: only the spliced `-limit` argv can refuse in that gap, and a
		// one-row PNG reaches it far under the capture's own pixel bound
		const width = config.media.magickLimits.width;
		const policy = readFileSync(
			new URL('../../src/core/media/engine/imagemagick-policy/policy.xml', import.meta.url),
			'utf8',
		);
		const ceiling = Number(/name="width" value="(\d+)"/.exec(policy)?.[1]);

		test('a capture wider than the install limit is refused by that limit in every format', async () => {
			expect(width + 1).toBeLessThan(ceiling);
			expect(width + 1).toBeLessThan(MAX_CAPTURE_PIXELS);
			const over = await realPng(width + 1, 1);
			for (const format of ['jpg', 'gif', 'webp']) {
				await expect(download({ format, file_data: staged(over) })).rejects.toMatchObject({
					code: 'tool.action_failed',
					// libpng's user limit, which ImageMagick sets from that same width
					message: expect.stringMatching(/width exceeds user limit/i),
				});
			}
		}, 30_000);

		const holdPermits = (count: number) => {
			const admission = converterAdmission();
			let release = (): void => {};
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const holders = Array.from({ length: count }, () => admission.run('test_hold', () => gate));
			return {
				admission,
				release: async () => {
					release();
					await Promise.all(holders);
				},
			};
		};

		test('with every converter permit taken, the export is refused at once, never queued', async () => {
			const held = holdPermits(converterAdmission().concurrency);
			try {
				expect(held.admission.active).toBe(held.admission.concurrency);
				const started = performance.now();
				await expect(
					download({ format: 'gif', file_data: staged(SAMPLE_PNG_BASE64) }),
				).rejects.toMatchObject({ code: 'rate.limited' });
				// core's queue would hold it for DEDALO_MEDIA_CONVERT_QUEUE_SECONDS first
				expect(performance.now() - started).toBeLessThan(1000);
			} finally {
				await held.release();
			}
			expect((await download({ format: 'gif', file_data: staged(SAMPLE_PNG_BASE64) })).ok).toBe(
				true,
			);
		});

		// a permit taken around runToolBinary as well would find none left
		test('with one permit left, the export holds exactly one: it converts', async () => {
			const held = holdPermits(converterAdmission().concurrency - 1);
			try {
				expect((await download({ format: 'jpg', file_data: staged(SAMPLE_PNG_BASE64) })).ok).toBe(
					true,
				);
			} finally {
				await held.release();
			}
		});
	},
);

// the permit is taken around gdal_translate's run: a stand-in that writes its output
// file proves the permit rules wherever GDAL is missing (the CI image)
describe('tool_uca_maps raster_download — the GeoTIFF run and the converter permits', () => {
	let standIn = '';
	const geotiff = () =>
		rasterDownload(
			contextOf({
				format: 'geotiff',
				file_data: staged(SAMPLE_PNG_BASE64),
				bounds: SAMPLE_BOUNDS,
			}),
			{ resolveGdal: async () => standIn },
		);
	const holdPermits = (count: number) => {
		const admission = converterAdmission();
		let release = (): void => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const holders = Array.from({ length: count }, () => admission.run('test_hold', () => gate));
		return async () => {
			release();
			await Promise.all(holders);
		};
	};

	// the folder is removed only once it exists: never a path built from an unset one
	let standInDir: string | null = null;
	beforeAll(() => {
		standInDir = mkdtempSync(join(tmpdir(), 'uca_gdal_translate_'));
		standIn = join(standInDir, 'gdal_translate');
		// writes its last argument, the output gdal_translate is asked for
		writeFileSync(standIn, '#!/bin/sh\nfor last; do :; done\nprintf "II*" > "$last"\n');
		chmodSync(standIn, 0o755);
	});
	afterAll(() => {
		if (standInDir !== null) {
			rmSync(standInDir, { recursive: true, force: true });
		}
	});

	test('the GDAL run takes a permit: with every one taken, it is refused at once', async () => {
		const release = holdPermits(converterAdmission().concurrency);
		try {
			const started = performance.now();
			await expect(geotiff()).rejects.toMatchObject({ code: 'rate.limited' });
			expect(performance.now() - started).toBeLessThan(1000);
		} finally {
			await release();
		}
	});

	test('the GDAL run holds no more than one permit: with one left, it converts', async () => {
		const release = holdPermits(converterAdmission().concurrency - 1);
		try {
			const exported = await geotiff();
			expect(exported.ok).toBe(true);
			expect(Buffer.from(dataOf(exported).content_base64 as string, 'base64').toString()).toBe(
				'II*',
			);
		} finally {
			await release();
		}
	});
});

describe.skipIf(!HAVE_GDAL)(
	'tool_uca_maps raster_download — real GeoTIFF georeference (needs gdal_translate)',
	() => {
		test("geotiff: assigns the REAL EPSG:3857 corners sent in bounds, not v6's degrees-as-meters", async () => {
			const response: ToolResponse = await download({
				format: 'geotiff',
				file_data: staged(SAMPLE_PNG_BASE64),
				bounds: SAMPLE_BOUNDS,
				file_name: 'mapa',
			});

			const data = dataOf(response);
			// the extension is the format's, not its menu name: '.tif', never '.geotiff'
			expect(data.filename).toBe('mapa.tif');
			expect(data.mime).toBe('image/tiff');

			// read back: the SRS and the corners are what was sent, not merely an exit 0
			const info = await withScratchDir(async (dir) => {
				const tif = join(dir, 'map.tif');
				await Bun.write(tif, Buffer.from(data.content_base64 as string, 'base64'));
				const probe = await runBinary(['gdalinfo', '-json', tif], { timeoutMs: 10_000 });
				expect(probe.ok).toBe(true);
				return JSON.parse(probe.stdout) as {
					coordinateSystem: { wkt: string };
					cornerCoordinates: { upperLeft: number[]; lowerRight: number[] };
				};
			});
			expect(info.coordinateSystem.wkt).toMatch(/ID\["EPSG",3857\]\]$/);
			expect(info.cornerCoordinates.upperLeft[0]).toBeCloseTo(SAMPLE_BOUNDS.west, 0);
			expect(info.cornerCoordinates.upperLeft[1]).toBeCloseTo(SAMPLE_BOUNDS.north, 0);
			expect(info.cornerCoordinates.lowerRight[0]).toBeCloseTo(SAMPLE_BOUNDS.east, 0);
			expect(info.cornerCoordinates.lowerRight[1]).toBeCloseTo(SAMPLE_BOUNDS.south, 0);
		});
	},
);

/**
 * tool_uca_maps — `object_pdf_report` and the dependency-free PDF writer under
 * it. The writer is verified by an outside reader (Poppler's `pdftotext` and
 * `pdfimages`), never by asserting on the bytes it wrote: wrong xref offsets,
 * stream lengths or WinAnsi encoding only show when a real reader opens the file.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { converterAdmission } from '../../src/core/media/engine/admission.ts';
import type { GatedToolActionSpec } from '../../src/core/tools/module.ts';
import { unguarded } from '../../src/core/tools/reason_keys.ts';
import { OBJECT_GEOJSON_KEY_DIR } from '../../tools/tool_uca_maps/js/upload_formats.js';
import { MAX_DOWNLOAD_BYTES } from '../../tools/tool_uca_maps/server/gdal.ts';
import {
	countVertices,
	IMAGE_READ_GATE,
	MAX_EMBEDDED_IMAGE_BYTES,
	MAX_EMBEDDED_IMAGES_TOTAL_BYTES,
	MAX_PDF_PAGES,
	MAX_PRINTED_COORDINATE_CHARS,
	MAX_PRINTED_VERTICES,
	MAX_PROPERTY_CHARS,
	objectPdfReport,
	printableProperties,
	printableText,
	readRequestedImages,
	reprojectCoordinates,
} from '../../tools/tool_uca_maps/server/pdf_report.ts';
import {
	encodeWinAnsi,
	PdfDocument,
	readJpegInfo,
	textWidth,
	wrapText,
} from '../../tools/tool_uca_maps/server/pdf_writer.ts';
import { MAX_LATITUDE, toWebMercator } from '../../tools/tool_uca_maps/server/web_mercator.ts';
import {
	contextOf,
	dataOf,
	expectCode,
	failureOf,
	loadAction,
	refusal,
	runFixtureBinary,
	stagedJson,
	sweptStaging,
	thrownBy,
} from './fixtures/tool_uca_maps/helpers.ts';
import { withImageFiles } from './fixtures/tool_uca_maps/image_slot.ts';

/** The object the console stages; only that key_dir of each caller used here is swept. */
const staged = (value: unknown) => stagedJson(OBJECT_GEOJSON_KEY_DIR, value);
const OBJECTS = sweptStaging(-1, OBJECT_GEOJSON_KEY_DIR);
sweptStaging(7, OBJECT_GEOJSON_KEY_DIR);

const scratch = mkdtempSync(join(tmpdir(), 'uca_pdf_'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Run the produced PDF through Poppler and give back its text. */
async function pdfText(bytes: Uint8Array, name: string): Promise<string> {
	const pdfPath = join(scratch, `${name}.pdf`);
	const txtPath = join(scratch, `${name}.txt`);
	writeFileSync(pdfPath, bytes);
	await runFixtureBinary(['pdftotext', '-enc', 'UTF-8', pdfPath, txtPath]);
	return await Bun.file(txtPath).text();
}

describe('tool_uca_maps object_pdf_report — the per-image gate', () => {
	test('the per-image gate IS the get_image_file spec, not a second hand-written check', async () => {
		const declared = (await loadAction('get_image_file')) as GatedToolActionSpec;
		expect(String(IMAGE_READ_GATE.permission)).toBe(String(declared.permission));
		expect(Number(IMAGE_READ_GATE.minLevel)).toBe(Number(declared.minLevel));
		// the loader wraps every handler (the reason-key guard): compare the function behind it
		expect(IMAGE_READ_GATE.handler).toBe(unguarded(declared.handler));
	});
});

describe('toWebMercator / reprojectCoordinates', () => {
	test('a known point lands where EPSG:3857 puts it', () => {
		// Sagunto, roughly — checked against the standard spherical formula
		const [x, y] = toWebMercator([39.6766, -0.2726]);
		expect(x).toBeCloseTo(-30345.69, 1);
		expect(y).toBeCloseTo(4819057.36, 1);
		// GeoJSON order is [lon, lat]: the document must not swap it
		expect(reprojectCoordinates([-0.2726, 39.6766])).toEqual([-30345.69, 4819057.37]);
	});

	test('the pole is clamped to the projection limit, never Infinity in the document', () => {
		// the grid is square: the clamped y is the half-world, as x is at lon 180
		const limit = toWebMercator([MAX_LATITUDE, 0])[1];
		expect(limit).toBeCloseTo(toWebMercator([0, 180])[0], 1);
		expect(limit).toBeCloseTo(20037508.34, 1);
		expect(toWebMercator([90, 0])[1]).toBe(limit);
		expect(toWebMercator([-90, 0])[1]).toBe(toWebMercator([-MAX_LATITUDE, 0])[1]);
		expect(reprojectCoordinates([0, 90])).toEqual([0, 20037508.34]);
	});

	test('a nested polygon ring is reprojected at every depth', () => {
		const ring = [
			[
				[0, 0],
				[1, 1],
			],
		];
		const out = reprojectCoordinates(ring) as number[][][];
		expect(out[0]?.[0]).toEqual([0, 0]);
		expect(out[0]?.[1]?.[0]).toBeCloseTo(111319.49, 1);
	});
});

describe('printableProperties — v6 filter, verbatim', () => {
	test('keeps scalars and drops nulls, the two internal keys and every object', () => {
		expect(
			printableProperties({
				name: 'Muralla',
				area: 412,
				color: '#ff0000',
				layer_id: 3,
				missing: null,
				uca_maps: { images: [1, 2] },
			}),
		).toEqual([
			['name', 'Muralla'],
			['area', '412'],
		]);
	});

	test('a non-object is simply empty, never a throw', () => {
		expect(printableProperties(null)).toEqual([]);
		expect(printableProperties('nope')).toEqual([]);
	});
});

describe('readRequestedImages — what may be asked for', () => {
	test('reads a well-formed entry', () => {
		expect(
			readRequestedImages([
				{ section_tipo: 'test3', section_id: 12, tipo: 'test99', name: 'a.jpg' },
			]),
		).toEqual([{ section_tipo: 'test3', section_id: 12, tipo: 'test99', name: 'a.jpg' }]);
	});

	test('a file path is NOT a way to name an image — only record identity is read', () => {
		const [first] = readRequestedImages([
			{
				section_tipo: 'test3',
				section_id: 12,
				tipo: 'test99',
				file_path: '/etc/passwd',
				absolutePath: '/etc/passwd',
			},
		]);
		expect(first).toBeDefined();
		expect(Object.keys(first as object).sort()).toEqual([
			'name',
			'section_id',
			'section_tipo',
			'tipo',
		]);
	});

	test('malformed entries are skipped and the list is capped at 30', () => {
		const many = Array.from({ length: 40 }, (_value, index) => ({
			section_tipo: 'test3',
			section_id: index,
			tipo: 'test99',
		}));
		expect(readRequestedImages(many)).toHaveLength(30);
		expect(readRequestedImages([{ section_tipo: 'test3' }, null, 7])).toEqual([]);
	});

	test('nothing asked for is not an error', () => {
		expect(readRequestedImages(undefined)).toEqual([]);
	});

	test('a non-list is refused as request.invalid_options', () => {
		expectCode(
			thrownBy(() => readRequestedImages('test3')),
			'request.invalid_options',
		);
	});
});

describe('pdf_writer — encoding and wrapping', () => {
	test('WinAnsi keeps Western-European accents as one byte each', () => {
		expect(Array.from(encodeWinAnsi('áéíóúñüç'))).toEqual([
			0xe1, 0xe9, 0xed, 0xf3, 0xfa, 0xf1, 0xfc, 0xe7,
		]);
	});

	test('a codepoint the encoding cannot express is visibly a question mark, never dropped', () => {
		expect(Array.from(encodeWinAnsi('文'))).toEqual([0x3f]);
		expect(encodeWinAnsi('a文b')).toHaveLength(3);
	});

	test('a word longer than the line is broken rather than run off the page', () => {
		const lines = wrapText('x'.repeat(500), 10, false, 200);
		expect(lines.length).toBeGreaterThan(1);
		expect(lines.join('')).toBe('x'.repeat(500));
	});

	test("a geometry's coordinates wrap between pairs, in one pass, without losing a char", () => {
		const ring: number[][] = [];
		for (let i = 0; i <= 3000; i++) ring.push([-0.4123456789 + i * 1e-5, 39.4123456789 + i * 1e-5]);
		const json = JSON.stringify([ring]);
		// 3000 vertices: enough for a quadratic cut to take seconds, and the wrap
		// is synchronous, so it would hold the whole server that long
		const started = performance.now();
		const lines = wrapText(json, 9, false, 480);
		expect(performance.now() - started).toBeLessThan(1000);
		expect(lines.length).toBeGreaterThan(10);
		expect(lines.join('')).toBe(json);
		for (const line of lines.slice(0, -1)) expect(line.endsWith('],')).toBe(true);
		for (const line of lines) expect(textWidth(line, 9, false)).toBeLessThanOrEqual(480);
	});

	// the cut lands after "],", and the tail it carries plus the next char is
	// already wider than the line: one cut is not enough
	test('a tail carried past a "]," cut is cut again when it still overflows', () => {
		const word = `${'x'.repeat(19)}],${'W'.repeat(40)}`;
		const lines = wrapText(word, 10, false, 100);
		expect(lines.join('')).toBe(word);
		for (const line of lines) expect(textWidth(line, 10, false)).toBeLessThanOrEqual(100);
	});

	test('accented, unencodable and bold text wraps within the line, every char kept', () => {
		const word = 'áéíóú文ñ'.repeat(60);
		const lines = wrapText(word, 10, true, 200);
		expect(lines.length).toBeGreaterThan(1);
		expect(lines.join('')).toBe(word);
		for (const line of lines) expect(textWidth(line, 10, true)).toBeLessThanOrEqual(200);
	});

	test('readJpegInfo refuses what it cannot embed', () => {
		expect(readJpegInfo(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBeNull(); // a PNG
		expect(readJpegInfo(new Uint8Array([]))).toBeNull();
	});

	test('readJpegInfo reads a gray or RGB frame and refuses a CMYK one', () => {
		// SOI, then an SOF0 segment: precision, height 261, width 519, the component count
		const frame = (components: number) =>
			new Uint8Array([
				0xff,
				0xd8,
				0xff,
				0xc0,
				0x00,
				8 + components * 3,
				0x08,
				0x01,
				0x05,
				0x02,
				0x07,
				components,
				...Array.from({ length: components }, (_value, index) => [index + 1, 0x11, 0x00]).flat(),
			]);
		expect(readJpegInfo(frame(1))).toEqual({ width: 519, height: 261, components: 1 });
		expect(readJpegInfo(frame(3))).toEqual({ width: 519, height: 261, components: 3 });
		expect(readJpegInfo(frame(4))).toBeNull();
	});
});

describe('pdf_writer — the file a real reader sees', () => {
	test('Poppler opens the document and reads its text back, accents included', async () => {
		const pdf = new PdfDocument();
		pdf.text('Propiedades del objeto', { size: 18, bold: true });
		pdf.rule();
		pdf.text('Muralla de la Almoina — año 1238', { size: 10 });
		pdf.text('Coordenadas: -0,2726 / 39,6766', { size: 10 });

		const text = await pdfText(pdf.build(), 'accents');

		expect(text).toContain('Propiedades del objeto');
		expect(text).toContain('Muralla de la Almoina');
		expect(text).toContain('año 1238');
	});

	test('content longer than one page really becomes more than one page', async () => {
		const pdf = new PdfDocument();
		for (let index = 0; index < 220; index++) {
			pdf.text(`line number ${index}`, { size: 10 });
		}
		const text = await pdfText(pdf.build(), 'paged');

		expect(text).toContain('line number 0');
		expect(text).toContain('line number 219');
		// 13.5 pt leading on a 730 pt column is 54 lines a page; Poppler ends
		// every page with a form feed
		expect(text.split('\f').length - 1).toBe(5);
	});
});

/** ImageMagick 7, or 6's `convert`: what builds a real JPEG for these gates. */
const MAGICK = Bun.which('magick') ?? Bun.which('convert');
const HAVE_MAGICK = MAGICK !== null;

/** A real encoder's JPEG, built at test time rather than checked in as a blob;
 * `extra` adds encoder options (a grayscale colorspace). */
async function realJpeg(
	name: string,
	size = '2x2',
	extra: readonly string[] = [],
): Promise<Uint8Array> {
	const target = join(scratch, `${name}.jpg`);
	await runFixtureBinary([MAGICK ?? 'magick', '-size', size, 'xc:red', ...extra, target]);
	return new Uint8Array(await Bun.file(target).arrayBuffer());
}

/** Poppler's image listing of `bytes`: one row per image it found. */
async function pdfImages(
	bytes: Uint8Array,
	name: string,
): Promise<{ rows: string[]; errors: string }> {
	const pdfPath = join(scratch, `${name}.pdf`);
	writeFileSync(pdfPath, bytes);
	const proc = Bun.spawn(['pdfimages', '-list', pdfPath], { stdout: 'pipe', stderr: 'pipe' });
	const [listing, errors] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	expect(await proc.exited).toBe(0);
	// a two-line header, then the images
	return { rows: listing.trim().split('\n').slice(2), errors };
}

describe('pdf_writer — an embedded image is really IN the file', () => {
	// the text round trip stays green with a broken `/XObject` key (pdf.image()
	// still answers true, so no "could not be embedded" note): only an image
	// reader shows that the pictures are gone
	test.skipIf(!HAVE_MAGICK)(
		'Poppler finds the image, and reports no syntax error doing it (needs ImageMagick)',
		async () => {
			const pdf = new PdfDocument();
			pdf.text('con imagen', { size: 12 });
			expect(pdf.image(await realJpeg('tiny'))).toBe(true);

			const { rows, errors } = await pdfImages(pdf.build(), 'embedded');
			expect(errors).not.toMatch(/Syntax Error/);
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatch(/jpeg/i);
		},
	);

	// with one image every index is 0: only two different ones, on two pages,
	// show that each page names its own XObject
	test.skipIf(!HAVE_MAGICK)(
		'two different images, a page apart, each keep their own size and colour (needs ImageMagick)',
		async () => {
			const pdf = new PdfDocument();
			expect(pdf.image(await realJpeg('first_rgb', '7x3'))).toBe(true);
			for (let index = 0; index < 60; index++) pdf.text(`line ${index}`, { size: 10 });
			expect(pdf.image(await realJpeg('second_gray', '4x9', ['-colorspace', 'Gray']))).toBe(true);

			const { rows, errors } = await pdfImages(pdf.build(), 'two_images');
			expect(errors).not.toMatch(/Syntax Error/);
			// page, num, type, width, height, color
			const listed = rows.map((row) => row.trim().split(/\s+/).slice(0, 6));
			expect(listed).toEqual([
				['1', '0', 'image', '7', '3', 'rgb'],
				['2', '1', 'image', '4', '9', 'gray'],
			]);
		},
	);
});

describe('objectPdfReport — the whole document', () => {
	test('refuses a request with no geometry at all, or one that is not an object', async () => {
		await expect(objectPdfReport(contextOf({}))).rejects.toMatchObject({
			code: 'request.invalid_options',
		});
		const texto = staged('texto');
		await expect(objectPdfReport(contextOf({ file_data: texto }))).rejects.toMatchObject({
			code: 'request.invalid_options',
		});
		expect(existsSync(resolve(OBJECTS, texto.tmp_name))).toBe(false);
	});

	test('builds a readable report from an object with properties and a geometry', async () => {
		const file_data = staged({
			type: 'Feature',
			properties: { name: 'Muralla', área: '1.240 m²' },
			geometry: { type: 'Point', coordinates: [-0.2726, 39.6766] },
		});
		const response = await objectPdfReport(contextOf({ elevation: 412, file_data }));
		// one object per sheet: core keeps a completed staged file forever
		expect(existsSync(resolve(OBJECTS, file_data.tmp_name))).toBe(false);

		const data = dataOf<{ content_base64: string; filename: string; mime: string }>(response);
		expect(data.mime).toBe('application/pdf');
		expect(data.filename).toBe('uca_maps_object.pdf');

		const text = await pdfText(
			new Uint8Array(Buffer.from(data.content_base64, 'base64')),
			'report',
		);

		expect(text).toContain('Object properties');
		expect(text).toContain('Muralla');
		expect(text).toContain('1.240 m²');
		expect(text).toContain('Elevation: 412 m');
		expect(text).toContain('EPSG:4326');
		expect(text).toContain('EPSG:3857');
		// the reprojected coordinate really is the Mercator one, not a copy
		expect(text).toContain('-30345');
	});

	// the client sends the labels in the user's language; an empty one is a
	// missing translation and falls back, never printing a blank heading
	test('prints the labels the client sends, and the English one for an empty label', async () => {
		const file_data = staged({
			type: 'Feature',
			properties: { name: 'Muralla' },
			geometry: { type: 'Point', coordinates: [-0.2726, 39.6766] },
		});
		const response = await objectPdfReport(
			contextOf({ file_data, labels: { title: 'Propiedades del objeto', geometry: '' } }),
		);
		const text = await pdfText(
			new Uint8Array(
				Buffer.from(dataOf<{ content_base64: string }>(response).content_base64, 'base64'),
			),
			'labels',
		);
		expect(text).toContain('Propiedades del objeto');
		expect(text).not.toContain('Object properties');
		expect(text).toContain('Geometry');
	});

	// test99 is the generic TLD's component_image: a real JPEG is planted at
	// this id in the suite's MARKED media root, so only the gate can keep it out
	const IMAGE = { section_tipo: 'test3', tipo: 'test99', section_id: 905104 };

	async function reportFor(userId: number, admin: boolean): Promise<Uint8Array> {
		const response = await objectPdfReport(
			contextOf(
				{
					file_data: stagedJson(
						OBJECT_GEOJSON_KEY_DIR,
						{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [0, 0] } },
						userId,
					),
					images: [{ ...IMAGE, name: 'secreta.jpg' }],
				},
				userId,
				{ admin },
			),
		);
		return new Uint8Array(
			Buffer.from(dataOf<{ content_base64: string }>(response).content_base64, 'base64'),
		);
	}

	test('an image the caller may not read is NAMED in the document as refused', async () => {
		const text = await pdfText(await reportFor(7, false), 'forbidden');
		expect(text).toContain('secreta.jpg');
		expect(text).toContain('you may not read this record');
		expect(text).not.toContain('could not be embedded');
	});

	test.skipIf(!HAVE_MAGICK)(
		'a refused image is left out although it embeds for a caller who may read it (needs ImageMagick)',
		async () => {
			const jpeg = [
				{ quality: 'default', extension: 'jpg', bytes: await realJpeg('tiny') },
			] as const;
			await withImageFiles(IMAGE, jpeg, async () => {
				const refused = await reportFor(7, false);
				expect(await pdfText(refused, 'forbidden_planted')).toContain(
					'you may not read this record',
				);
				expect((await pdfImages(refused, 'forbidden_planted')).rows).toHaveLength(0);

				// control: the same record, for a caller who may read it, is embedded
				const allowed = await reportFor(-1, true);
				expect(await pdfText(allowed, 'allowed')).not.toContain('Not included');
				expect((await pdfImages(allowed, 'allowed')).rows).toHaveLength(1);
			});
		},
	);
});

describe('objectPdfReport — bounded, whatever the object holds', () => {
	test('countVertices counts the pairs at any depth, and stops just past its limit', () => {
		expect(countVertices([1, 2], 10)).toBe(1);
		expect(
			countVertices(
				[
					[
						[0, 0],
						[1, 0],
						[1, 1],
					],
					[[5, 5]],
				],
				10,
			),
		).toBe(4);
		expect(countVertices(null, 10)).toBe(0);
		const ring = Array.from({ length: 50 }, (_unused, index) => [index, index]);
		expect(countVertices([ring, ring], 7)).toBe(8);
	});

	test('printableText cuts a key or value at its limit, counted in characters, not UTF-16 units', () => {
		expect(printableText('Muralla')).toBe('Muralla');
		const long = `${'a'.repeat(MAX_PROPERTY_CHARS)}TAIL`;
		expect(printableText(long)).toBe(`${'a'.repeat(MAX_PROPERTY_CHARS)}…`);
		// an astral character is two UTF-16 units: exactly the limit is kept whole
		const astral = '𐌀'.repeat(MAX_PROPERTY_CHARS);
		expect(printableText(astral)).toBe(astral);
		expect(printableText(`${astral}𐌀`)).toBe(`${astral}…`);
		expect(printableText(`${astral}x`)).toBe(`${astral}…`);
	});

	test('a writer told its page limit refuses the page past it, with a reason the user reads', async () => {
		const pdf = new PdfDocument({ maxPages: 2 });
		await refusal(
			() => {
				for (let line = 0; line < 400; line++) pdf.text(`line ${line}`);
			},
			'media.too_large',
			'pdf_too_long',
		);
	});

	test('the page limit also holds for what is not text: a rule or an image starts no page past it', async () => {
		const pdf = new PdfDocument({ maxPages: 2 });
		await refusal(
			() => {
				for (let rule = 0; rule < 400; rule++) pdf.rule();
			},
			'media.too_large',
			'pdf_too_long',
		);
	});

	test('a text longer than the pages left can hold is refused before it is wrapped', async () => {
		const pdf = new PdfDocument({ maxPages: 2 });
		const started = performance.now();
		// one word: wrapping it would cut it piece by piece across every page
		await refusal(() => pdf.text('9'.repeat(5_000_000)), 'media.too_large', 'pdf_too_long');
		expect(performance.now() - started).toBeLessThan(1000);
		// what one page holds is still written
		pdf.text('9'.repeat(3000), { size: 9 });
	});

	test('a geometry past the vertex limit is summarized, never printed in both projections', async () => {
		const ring = Array.from({ length: MAX_PRINTED_VERTICES + 1 }, (_unused, index) => [
			-0.2 + index / 1e5,
			39.6,
		]);
		const file_data = staged({
			type: 'Feature',
			properties: { name: 'Costa' },
			geometry: { type: 'LineString', coordinates: ring },
		});
		const response = await objectPdfReport(contextOf({ file_data }));
		const text = await pdfText(
			new Uint8Array(
				Buffer.from(dataOf<{ content_base64: string }>(response).content_base64, 'base64'),
			),
			'too_many_vertices',
		);
		expect(text).toContain('Type: LineString');
		expect(text).toContain(`Vertices: > ${MAX_PRINTED_VERTICES}`);
		expect(text).toContain('download the object as GeoJSON');
		expect(text).not.toContain('EPSG:4326');
		expect(text).not.toContain('EPSG:3857');
	});

	test('a geometry AT the vertex limit is still printed in full', async () => {
		const ring = Array.from({ length: MAX_PRINTED_VERTICES }, (_unused, index) => [index, 1]);
		const file_data = staged({
			type: 'Feature',
			properties: {},
			geometry: { type: 'LineString', coordinates: ring },
		});
		const response = await objectPdfReport(contextOf({ file_data }));
		const text = await pdfText(
			new Uint8Array(
				Buffer.from(dataOf<{ content_base64: string }>(response).content_base64, 'base64'),
			),
			'at_vertex_limit',
		);
		expect(text).toContain('EPSG:4326');
		expect(text).toContain('EPSG:3857');
		expect(text).not.toContain('Vertices:');
	});

	test("a position's extra members count against the character bound: few vertices, still summarized", async () => {
		const bloated = [0, 0, 'x'.repeat(MAX_PRINTED_COORDINATE_CHARS)];
		const file_data = staged({
			type: 'Feature',
			properties: {},
			geometry: { type: 'LineString', coordinates: [bloated, [1, 1], [2, 2]] },
		});
		const text = await sheetText(contextOf({ file_data }), 'extra_members');
		expect(text).toContain('Vertices: 3');
		expect(text).toContain('download the object as GeoJSON');
		expect(text).not.toContain('EPSG:4326');
	});

	test('the summary prints in the labels the client sends', async () => {
		const ring = Array.from({ length: MAX_PRINTED_VERTICES + 1 }, (_unused, index) => [index, 1]);
		const file_data = staged({
			type: 'Feature',
			properties: {},
			geometry: { type: 'LineString', coordinates: ring },
		});
		const text = await sheetText(
			contextOf({
				file_data,
				labels: { vertices: 'Vértices', geometry_not_printed: 'NOPRINT-ES' },
			}),
			'summary_labels',
		);
		expect(text).toContain(`Vértices: > ${MAX_PRINTED_VERTICES}`);
		expect(text).toContain('NOPRINT-ES');
		expect(text).not.toContain('download the object as GeoJSON');
	});

	// each marker is its own word: a split one would make not.toContain vacuous
	const tailed = (marker: string) => `${'word '.repeat(MAX_PROPERTY_CHARS / 5)}${marker}`;

	test('every printed text the request supplies is cut at its limit: value, key, type, label, caption', async () => {
		const file_data = stagedJson(
			OBJECT_GEOJSON_KEY_DIR,
			{
				type: 'Feature',
				properties: { note: tailed('VALUETAIL'), [tailed('KEYTAIL')]: 'x' },
				geometry: { type: tailed('TYPETAIL'), coordinates: [0, 0] },
			},
			7,
		);
		// a caller who may not read the image: its caption is printed before the gate
		const text = await sheetText(
			contextOf(
				{
					file_data,
					labels: { title: tailed('LABELTAIL') },
					images: [
						{ section_tipo: 'test3', tipo: 'test99', section_id: 905104, name: tailed('NAMETAIL') },
					],
				},
				7,
				{ admin: false },
			),
			'long_texts',
		);
		expect(text).toContain('word word');
		expect(text).toContain('…');
		for (const marker of ['VALUETAIL', 'KEYTAIL', 'TYPETAIL', 'LABELTAIL', 'NAMETAIL']) {
			expect(text).not.toContain(marker);
		}
	});

	test('an object whose sheet would run past the page limit is refused, not built', async () => {
		const properties = Object.fromEntries(
			Array.from({ length: MAX_PDF_PAGES * 40 }, (_unused, index) => [`p${index}`, 'value']),
		);
		const file_data = staged({
			type: 'Feature',
			properties,
			geometry: { type: 'Point', coordinates: [0, 0] },
		});
		await refusal(objectPdfReport(contextOf({ file_data })), 'media.too_large', 'pdf_too_long');
		// refused or not, the staged object is consumed
		expect(existsSync(resolve(OBJECTS, file_data.tmp_name))).toBe(false);
	});

	test('with every converter permit held the sheet is refused at once, and its staged object consumed', async () => {
		const admission = converterAdmission();
		let open = (): void => {};
		const gate = new Promise<void>((done) => {
			open = done;
		});
		const holders = Array.from({ length: admission.concurrency }, () =>
			admission.run('test.hold', () => gate),
		);
		try {
			// an object the layout refuses (pdf_too_long): laid out before the permit,
			// it would answer that instead of the refusal for load
			const properties = Object.fromEntries(
				Array.from({ length: MAX_PDF_PAGES * 40 }, (_unused, index) => [`p${index}`, 'value']),
			);
			const file_data = staged({
				type: 'Feature',
				properties,
				geometry: { type: 'Point', coordinates: [0, 0] },
			});
			const startedAt = Date.now();
			expectCode(await failureOf(objectPdfReport(contextOf({ file_data }))), 'rate.limited');
			// refused, never queued behind core's conversions
			expect(Date.now() - startedAt).toBeLessThan(1000);
			expect(admission.queued).toBe(0);
			// the staged object is claimed before the permit, so the refusal consumes it
			expect(existsSync(resolve(OBJECTS, file_data.tmp_name))).toBe(false);
		} finally {
			open();
			await Promise.all(holders);
		}
		expect(admission.active).toBe(0);
	});

	test.skipIf(!HAVE_MAGICK)(
		'an image file past the embed limit is named, never read into the sheet (needs ImageMagick)',
		async () => {
			const IMAGE = { section_tipo: 'test3', tipo: 'test99', section_id: 905104 };
			const sheetWith = async (bytes: Uint8Array): Promise<Uint8Array> =>
				withImageFiles(
					IMAGE,
					[{ quality: 'default', extension: 'jpg', bytes }] as const,
					async () => {
						const response = await objectPdfReport(
							contextOf(
								{
									file_data: stagedJson(
										OBJECT_GEOJSON_KEY_DIR,
										{
											type: 'Feature',
											properties: {},
											geometry: { type: 'Point', coordinates: [0, 0] },
										},
										-1,
									),
									images: [{ ...IMAGE, name: 'enorme.jpg' }],
									labels: { image_too_large: 'GRANDE-ES' },
								},
								-1,
								{ admin: true },
							),
						);
						return new Uint8Array(
							Buffer.from(dataOf<{ content_base64: string }>(response).content_base64, 'base64'),
						);
					},
				);

			const tiny = await realJpeg('padded');
			// still a JPEG the writer accepts: trailing bytes after its end marker
			const padded = new Uint8Array(MAX_EMBEDDED_IMAGE_BYTES + 1);
			padded.set(tiny, 0);
			const refused = await sheetWith(padded);
			expect(await pdfText(refused, 'too_large_image')).toContain('GRANDE-ES');
			expect((await pdfImages(refused, 'too_large_image')).rows).toHaveLength(0);

			// control: the same JPEG under the limit is embedded
			const embedded = await sheetWith(tiny);
			expect(await pdfText(embedded, 'small_image')).not.toContain('Not included');
			expect((await pdfImages(embedded, 'small_image')).rows).toHaveLength(1);
		},
	);

	test.skipIf(!HAVE_MAGICK)(
		'the images together stay within their total: the one past it is named, never read (needs ImageMagick)',
		async () => {
			const IMAGE = { section_tipo: 'test3', tipo: 'test99', section_id: 905104 };
			// each at the per-image limit, so exactly this many fill the total
			const fitting = MAX_EMBEDDED_IMAGES_TOTAL_BYTES / MAX_EMBEDDED_IMAGE_BYTES;
			const tiny = await realJpeg('budget');
			const padded = new Uint8Array(MAX_EMBEDDED_IMAGE_BYTES);
			padded.set(tiny, 0);
			const sheet = await withImageFiles(
				IMAGE,
				[{ quality: 'default', extension: 'jpg', bytes: padded }] as const,
				async () => {
					const response = await objectPdfReport(
						contextOf(
							{
								file_data: stagedJson(
									OBJECT_GEOJSON_KEY_DIR,
									{
										type: 'Feature',
										properties: {},
										geometry: { type: 'Point', coordinates: [0, 0] },
									},
									-1,
								),
								images: Array.from({ length: fitting + 1 }, (_unused, index) => ({
									...IMAGE,
									name: `foto_${index}.jpg`,
								})),
								labels: { image_over_budget: 'LLENO-ES' },
							},
							-1,
							{ admin: true },
						),
					);
					return new Uint8Array(
						Buffer.from(dataOf<{ content_base64: string }>(response).content_base64, 'base64'),
					);
				},
			);
			expect(sheet.length).toBeLessThan(MAX_DOWNLOAD_BYTES);
			expect((await pdfImages(sheet, 'over_budget')).rows).toHaveLength(fitting);
			const text = await pdfText(sheet, 'over_budget');
			expect(text.split('LLENO-ES').length - 1).toBe(1);
			expect(text).toContain(`foto_${fitting}.jpg`);
		},
	);

	test('an image the caller may read but whose file is gone is named as not embedded', async () => {
		const IMAGE = { section_tipo: 'test3', tipo: 'test99', section_id: 905104 };
		const text = await sheetText(
			contextOf(
				{
					file_data: stagedJson(
						OBJECT_GEOJSON_KEY_DIR,
						{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [0, 0] } },
						-1,
					),
					images: [{ ...IMAGE, name: 'perdida.jpg' }],
					labels: { image_missing: 'PERDIDA-ES' },
				},
				-1,
				{ admin: true },
			),
			'missing_image',
		);
		expect(text).toContain('perdida.jpg');
		expect(text).toContain('PERDIDA-ES');
	});
});

/** The text Poppler reads from the sheet the action answered. */
async function sheetText(
	ctx: Parameters<typeof objectPdfReport>[0],
	name: string,
): Promise<string> {
	const response = await objectPdfReport(ctx);
	return pdfText(
		new Uint8Array(
			Buffer.from(dataOf<{ content_base64: string }>(response).content_base64, 'base64'),
		),
		name,
	);
}

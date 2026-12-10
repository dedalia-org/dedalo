/**
 * `object_pdf_report`: the selected object's properties, geometry and images as
 * one PDF (v6 `special_tools.js` `create_pdf`, built in the browser from a CDN
 * script that `script-src 'self'` blocks). The request names images by RECORD
 * identity only, never a file path, and each one passes the same `record_tipo`
 * gate as `get_image_file`; a refused image is named in the document.
 */

import type { ToolActionContext, ToolResponse } from '../../../src/core/tools/module.ts';
import { assertActionPermission } from '../../../src/core/tools/security.ts';
import { OBJECT_GEOJSON_KEY_DIR } from '../js/upload_formats.js';
import { withFreeConverterSlot } from './converter_permit.ts';
import { downloadAnswer } from './download_answer.ts';
import { MAX_DOWNLOAD_BYTES } from './gdal.ts';
import { type EmbedRefusal, getImageFile, resolveEmbeddableImage } from './image_media.ts';
import { PdfDocument } from './pdf_writer.ts';
import { invalidOptions, tooLarge } from './reasons.ts';
import { takeStagedJson } from './staged_upload.ts';
import { toWebMercator } from './web_mercator.ts';

/** v6's own cap for the same document ("Imágenes asociadas (Max. 30)"). */
const MAX_IMAGES = 30;

/** Past this the sheet prints the vertex count, not both projections (some 17
 * pages of coordinates): the staged object may be a 64 MB coastline. */
export const MAX_PRINTED_VERTICES = 2000;

/** The same bound in characters, for what counting pairs misses: a position's
 * extra members. 2000 vertices at full double precision stay under it. */
export const MAX_PRINTED_COORDINATE_CHARS = 100_000;

/** A property's key or value is printed up to here, then cut with an ellipsis. */
export const MAX_PROPERTY_CHARS = 2000;

/** The sheet asks for the thumbnail, then the default tier: an original it
 * fell back to is named in the document, never read whole. */
export const MAX_EMBEDDED_IMAGE_BYTES = 4 * 1024 * 1024;

/** What all the embedded images may weigh together: the sheet, its base64 copy
 * (4/3 of it) and the images read stay bounded, and the file stays well under
 * `MAX_DOWNLOAD_BYTES`. An image past what is left is named, not read. */
export const MAX_EMBEDDED_IMAGES_TOTAL_BYTES = 40 * 1024 * 1024;

/** The geometry, the properties and 30 images fit well inside; the file is
 * built and base64-encoded in memory, so its size is refused, never streamed. */
export const MAX_PDF_PAGES = 100;

/** The gate every embedded image passes: the spec `get_image_file` declares in
 * `index.ts`, pinned equal to it by a unit gate so the two cannot drift. */
export const IMAGE_READ_GATE = {
	permission: 'record_tipo',
	minLevel: 1,
	handler: getImageFile,
} as const;

/** Negative zero is a real IEEE value and a nonsense coordinate. */
function normalizeZero(value: number): number {
	return Object.is(value, -0) ? 0 : value;
}

/** Reproject a GeoJSON coordinate tree of any nesting depth, in place-free
 * fashion (a new tree), leaving anything that is not a coordinate pair alone. */
export function reprojectCoordinates(coordinates: unknown): unknown {
	if (!Array.isArray(coordinates)) {
		return coordinates;
	}
	if (typeof coordinates[0] === 'number' && typeof coordinates[1] === 'number') {
		const [x, y] = toWebMercator([coordinates[1], coordinates[0]]);
		// `(-0).toFixed(2)` is "-0.00", and `Number("-0.00")` is negative zero:
		// the prime meridian would be printed as "-0" in every document
		return [normalizeZero(Number(x.toFixed(2))), normalizeZero(Number(y.toFixed(2)))];
	}
	return coordinates.map((entry) => reprojectCoordinates(entry));
}

/**
 * The properties the document prints. v6's own filter, verbatim: a null
 * value, the two internal keys, and anything that is not a scalar are all
 * skipped — `uca_maps` (this tool's own bucket, which holds the image
 * descriptors printed further down) is an object and falls out here for free.
 */
export function printableProperties(properties: unknown): Array<[string, string]> {
	if (typeof properties !== 'object' || properties === null) {
		return [];
	}
	const rows: Array<[string, string]> = [];
	for (const [key, value] of Object.entries(properties as Record<string, unknown>)) {
		if (value === null || value === undefined) continue;
		if (key === 'color' || key === 'layer_id') continue;
		if (typeof value === 'object') continue;
		rows.push([key, String(value)]);
	}
	return rows;
}

/** The coordinate pairs in a GeoJSON coordinate tree, counted only up to
 * `limit + 1`: the caller needs to know whether it is over, not by how much. */
export function countVertices(coordinates: unknown, limit: number): number {
	let count = 0;
	const walk = (node: unknown): void => {
		if (count > limit || !Array.isArray(node)) return;
		if (typeof node[0] === 'number' && typeof node[1] === 'number') {
			count++;
			return;
		}
		for (const entry of node) walk(entry);
	};
	walk(coordinates);
	return count;
}

/** One printed key or value, cut at `MAX_PROPERTY_CHARS` code points. */
export function printableText(value: string): string {
	// a code point is one or two UTF-16 units: only the first 2N units are split
	if (value.length <= MAX_PROPERTY_CHARS) return value;
	const chars = Array.from(value.slice(0, MAX_PROPERTY_CHARS * 2));
	if (chars.length <= MAX_PROPERTY_CHARS && value.length <= MAX_PROPERTY_CHARS * 2) return value;
	return `${chars.slice(0, MAX_PROPERTY_CHARS).join('')}…`;
}

/** One image the caller asked to embed, as it arrives in the request. */
interface RequestedImage {
	section_tipo: string;
	section_id: number;
	tipo: string;
	name: string | null;
}

/** Reads the requested images, refusing a malformed list rather than
 * silently producing a document with nothing in it. */
export function readRequestedImages(raw: unknown): RequestedImage[] {
	if (raw === undefined || raw === null) {
		return [];
	}
	if (!Array.isArray(raw)) {
		throw invalidOptions('tool_uca_maps: images must be a list');
	}
	const images: RequestedImage[] = [];
	for (const entry of raw.slice(0, MAX_IMAGES)) {
		if (typeof entry !== 'object' || entry === null) continue;
		const record = entry as Record<string, unknown>;
		const sectionId = Number(record.section_id);
		if (
			typeof record.section_tipo !== 'string' ||
			typeof record.tipo !== 'string' ||
			!Number.isInteger(sectionId)
		) {
			continue;
		}
		images.push({
			section_tipo: record.section_tipo,
			section_id: sectionId,
			tipo: record.tipo,
			name: typeof record.name === 'string' ? record.name : null,
		});
	}
	return images;
}

/** One requested image once its record is checked: the file to embed, or why
 * there is none. */
interface ResolvedImage {
	caption: string;
	outcome: { absolutePath: string } | EmbedRefusal | 'forbidden';
}

export async function objectPdfReport(ctx: ToolActionContext): Promise<ToolResponse> {
	// staged, not in options: a detailed object outgrows them. Claimed before the
	// permit, so a refusal for load still consumes it
	const geojson = (await takeStagedJson(
		ctx,
		OBJECT_GEOJSON_KEY_DIR,
		'tool_uca_maps.objectPdfReport',
	)) as Record<string, unknown> | null;
	if (typeof geojson !== 'object' || geojson === null) {
		throw invalidOptions('tool_uca_maps: object_pdf_report needs the object as GeoJSON');
	}
	// the database lookups run before the permit: it is shared with core's
	// thumbnail conversions, and holds only the layout, the reads and the base64
	const images = await resolveImages(ctx);
	const content = await withFreeConverterSlot('tool_uca_maps.object_pdf_report', async () =>
		Buffer.from(await composeReport(ctx, geojson, images)).toString('base64'),
	);

	return downloadAnswer(ctx, content, 'uca_maps_object.pdf', 'application/pdf');
}

/** Each requested image through the `get_image_file` gate and core's media
 * lookup; nothing here reads an image file. */
async function resolveImages(ctx: ToolActionContext): Promise<ResolvedImage[]> {
	const resolved: ResolvedImage[] = [];
	for (const image of readRequestedImages(ctx.options.images)) {
		const caption = image.name ?? `${image.section_tipo} ${image.section_id}`;
		const imageOptions = {
			section_tipo: image.section_tipo,
			section_id: image.section_id,
			tipo: image.tipo,
		};
		const allowed = await assertActionPermission(IMAGE_READ_GATE, imageOptions, ctx.principal);
		const outcome = allowed.ok ? await resolveImagePath(imageOptions) : 'forbidden';
		resolved.push({ caption, outcome });
	}
	return resolved;
}

/** The sheet itself: properties, geometry and images, in the client's labels. */
async function composeReport(
	ctx: ToolActionContext,
	geojson: Record<string, unknown>,
	images: readonly ResolvedImage[],
): Promise<Uint8Array> {
	const options = ctx.options;
	const geometry = (geojson.geometry ?? {}) as Record<string, unknown>;
	const labels = (options.labels ?? {}) as Record<string, unknown>;
	// the client sends them, so they are cut like any other printed text
	const label = (key: string, fallback: string): string =>
		typeof labels[key] === 'string' && labels[key] !== ''
			? printableText(labels[key] as string)
			: fallback;

	const pdf = new PdfDocument({ maxPages: MAX_PDF_PAGES });

	pdf.text(label('title', 'Object properties'), { size: 18, bold: true, gap: 4 });
	pdf.text([options.tipo, options.section_tipo, options.section_id].filter(Boolean).join(' - '), {
		size: 9,
	});
	pdf.rule();

	// passed in, not re-fetched: a second third-party call could disagree
	// with the number the console already shows
	if (typeof options.elevation === 'number') {
		pdf.text(`${label('elevation', 'Elevation')}: ${options.elevation} m`, { size: 10 });
	}

	const rows = printableProperties(geojson.properties);
	if (rows.length === 0) {
		pdf.text(label('no_properties', 'This object has no properties.'), { size: 10, gap: 6 });
	} else {
		for (const [key, value] of rows) {
			pdf.text(printableText(key), { size: 10, bold: true });
			pdf.text(printableText(value), { size: 10, gap: 4 });
		}
	}

	pdf.text(label('geometry', 'Geometry'), { size: 14, bold: true, gap: 2 });
	pdf.rule();
	pdf.text(`${label('type', 'Type')}: ${printableText(String(geometry.type ?? '—'))}`, {
		size: 10,
		gap: 4,
	});
	const coordinates = geometry.coordinates ?? null;
	const vertices = countVertices(coordinates, MAX_PRINTED_VERTICES);
	// stringified only once the count allows it: never a 64 MB string for nothing
	const printed = vertices > MAX_PRINTED_VERTICES ? null : JSON.stringify(coordinates);
	if (printed === null || printed.length > MAX_PRINTED_COORDINATE_CHARS) {
		const count = printed === null ? `> ${MAX_PRINTED_VERTICES}` : String(vertices);
		pdf.text(`${label('vertices', 'Vertices')}: ${count}`, { size: 10 });
		pdf.text(
			label(
				'geometry_not_printed',
				'Too many vertices to print here: download the object as GeoJSON for its coordinates.',
			),
			{ size: 9, gap: 6 },
		);
	} else {
		pdf.text('EPSG:4326', { size: 10, bold: true });
		pdf.text(printed, { size: 9, gap: 4 });
		pdf.text('EPSG:3857', { size: 10, bold: true });
		pdf.text(JSON.stringify(reprojectCoordinates(coordinates)), { size: 9, gap: 6 });
	}

	if (images.length > 0) {
		pdf.text(`${label('images', 'Associated images')} (${images.length})`, {
			size: 14,
			bold: true,
			gap: 2,
		});
		pdf.rule();

		let budget = MAX_EMBEDDED_IMAGES_TOTAL_BYTES;
		for (const image of images) {
			pdf.text(printableText(image.caption), { size: 10, bold: true });

			if (image.outcome === 'forbidden') {
				pdf.text(label('image_forbidden', 'Not included: you may not read this record.'), {
					size: 9,
					gap: 4,
				});
				continue;
			}

			const jpeg =
				typeof image.outcome === 'string'
					? image.outcome
					: await readEmbeddableJpeg(image.outcome, budget);
			// the writer refuses a file that IS a jpeg by extension: a CMYK frame,
			// or a truncated upload
			const refusal = jpeg instanceof Uint8Array ? (pdf.image(jpeg) ? null : 'format') : jpeg;
			if (jpeg instanceof Uint8Array && refusal === null) budget -= jpeg.length;
			if (refusal !== null) {
				pdf.text(
					refusal === 'format'
						? label('image_format', 'Not included: this image format cannot be embedded.')
						: refusal === 'too_large'
							? label('image_too_large', 'Not included: this image is too large to embed.')
							: refusal === 'over_budget'
								? label(
										'image_over_budget',
										'Not included: the images before it already fill the size limit of the document.',
									)
								: label('image_missing', 'Not included: this image could not be embedded.'),
					{ size: 9, gap: 4 },
				);
			}
		}
	}

	const built = pdf.build();
	// a backstop: the bounds above keep the sheet far below it
	if (built.length > MAX_DOWNLOAD_BYTES) {
		throw tooLarge(
			`The PDF sheet (${built.length} bytes) exceeds the ${MAX_DOWNLOAD_BYTES}-byte limit`,
			'download_too_large',
		);
	}
	return built;
}

/** Where one image's embeddable file is, or why there is none. */
async function resolveImagePath(
	imageOptions: Record<string, unknown>,
): Promise<{ absolutePath: string } | EmbedRefusal> {
	try {
		const resolved = await resolveEmbeddableImage(imageOptions);
		return typeof resolved === 'string' ? resolved : { absolutePath: resolved.absolutePath };
	} catch {
		// a deleted record, a tier that vanished: named in the document, never a
		// failed report
		return 'missing';
	}
}

/** The bytes the sheet embeds for one image, or why there are none. */
async function readEmbeddableJpeg(
	resolved: { absolutePath: string },
	budget: number,
): Promise<Uint8Array | EmbedRefusal | 'too_large' | 'over_budget'> {
	try {
		const file = Bun.file(resolved.absolutePath);
		if (!(await file.exists())) return 'missing';
		if (file.size > MAX_EMBEDDED_IMAGE_BYTES) return 'too_large';
		if (file.size > budget) return 'over_budget';
		return new Uint8Array(await file.arrayBuffer());
	} catch {
		// a file swept since it was resolved: named in the document
		return 'missing';
	}
}

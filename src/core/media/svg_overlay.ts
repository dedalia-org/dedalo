/**
 * IMAGE SVG OVERLAY — the edit-view display envelope (PHP component_image
 * create_default_svg_string_node / get_svg_file_path / get_base_svg_url).
 *
 * The client's image EDIT view does not point an <img> at the raster directly —
 * it loads an `<object type="image/svg+xml" data="{base_svg_url}">`, an SVG
 * envelope that embeds the raster via `<image xlink:href="{quality url}">` and
 * anchors the vector annotation layers ("Capas de dibujo"). When the read omits
 * `base_svg_url` (no envelope on disk) the client falls back to the placeholder
 * SVG and shows nothing. So every uploaded/regenerated image MUST also get its
 * SVG envelope, and the read MUST emit its URL.
 *
 * The envelope lives in a literal `svg` sub-folder of the image tree:
 *   MEDIA_PATH + /image + initial_media_path + /svg + additional_path + /<id>.svg
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { config } from '../../config/config.ts';
import { type MediaTypeSpec, mediaTypeOf } from '../concepts/media.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { getModelByTipo } from '../ontology/resolver.ts';
import { replaceFirstHtmlTag } from '../resolve/html_text.ts';
import { writeAtomically } from './atomic.ts';
import { getDimensions } from './engine/imagemagick.ts';
import { managedFileSlots, moveToDeleted } from './file_ops.ts';
import { recordFromColumns, resolveMediaPathOptions } from './ontology_path.ts';
import { buildMediaLocation, type MediaIdentity, type MediaPathOptions } from './path.ts';
// The envelope's LOCATION lives in a leaf module (svg_location.ts) so the record
// movers (file_ops.ts, which this module imports) can retire and restore the
// envelope without an import cycle (RCZ-156). Re-exported: this module stays the
// envelope's public face.
import { svgOverlayLocation } from './svg_location.ts';
import { ENVELOPE_REFUSALS, svgEnvelopeRefusal } from './svg_safety.ts';
import { fileVersionToken } from './url_version.ts';

export { type SvgLocation, svgOverlayLocation } from './svg_location.ts';

/**
 * Build the default SVG envelope string (PHP create_default_svg_string_node):
 * an <svg> sized to the raster with one <g id="raster"><image xlink:href=…/>.
 * `rasterUrl` is the default-quality raster URL (what the client swaps on a
 * quality change).
 */
export function buildDefaultSvgString(width: number, height: number, rasterUrl: string): string {
	return `<svg version="1.1" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}" viewBox="0,0,${width},${height}"><g id="raster"><image width="${width}" height="${height}" xlink:href="${rasterUrl}"/></g></svg>`;
}

/** The default-quality raster URL used as the SVG's xlink:href (DEDALO_MEDIA_URL + relative path).
 * Exported for the regenerate drift-fix (media/repair.ts): the PERSISTED envelope must embed
 * exactly this relative URL — v6 regenerate_component rewrites it when it drifted. */
export function defaultRasterUrl(
	spec: MediaTypeSpec,
	identity: MediaIdentity,
	pathOpts: MediaPathOptions,
): string {
	const location = buildMediaLocation(
		spec,
		identity,
		spec.defaultQuality,
		spec.defaultExtension,
		pathOpts,
	);
	return `/dedalo/${config.mediaDir}${location.relativePath}`;
}

/**
 * Ensure the image's SVG envelope is on disk and in step with the raster (PHP
 * create_svg_file via regenerate_component). Reads the default-quality raster's
 * dimensions to size it. No-op (returns null) when that raster is absent.
 *
 * IT NEVER DESTROYS AN EXISTING ENVELOPE. PHP's regenerate_component
 * (class.component_image.php:1501-1513) `unlink`ed the file and wrote the default
 * template back, and the TS port inherited that — so every rebuild of a record's
 * derived tiers (a retouch deleted, a master replaced, a tool "Regenerate", the
 * post-delete tier resync in tools/versions.ts) silently threw away the vector
 * ANNOTATION LAYERS an archivist had drawn on the object. The layer data survives
 * in `lib_data`, so the record is not unrecoverable; what is destroyed is the
 * RENDERED overlay, which on a heritage image is scholarship — a curator's marks
 * on the object itself — and no derivative rebuild has any business deciding it
 * is disposable. Divergence recorded in
 * `engineering/wire_contract/WC-2026-08-09-image-svg-envelope-preserved.md`.
 *
 * So: absent (or unusable) → write the default template; present → keep every
 * layer and only RE-POINT the raster, which is the thing a rebuild can legitimately
 * have changed. The two branches are the same shape `media/repair.ts` already
 * chose for its own sweep; here it is the function's own contract, so no caller
 * can get it wrong by calling the obvious thing.
 */
export async function createDefaultSvgFile(
	spec: MediaTypeSpec,
	identity: MediaIdentity,
	pathOpts: MediaPathOptions,
): Promise<string | null> {
	if (spec.model !== 'component_image') return null;
	const rasterPath = buildMediaLocation(
		spec,
		identity,
		spec.defaultQuality,
		spec.defaultExtension,
		pathOpts,
	).absolutePath;
	if (!existsSync(rasterPath)) return null;

	// An unreadable raster is FATAL here. The previous `.catch(() => ({width:0,
	// height:0}))` wrote a 0x0 envelope, and a 0x0 <svg> renders as a blank edit
	// view — the record looks empty rather than broken, which is the worst of both.
	// The caller (regenerateImage) reports the failure; the record keeps its index.
	let dims: { width: number; height: number };
	try {
		dims = await getDimensions(rasterPath);
	} catch (error) {
		throw new Error(
			`svg envelope: cannot read the dimensions of ${rasterPath}: ${(error as Error).message}`,
		);
	}
	const rasterUrl = defaultRasterUrl(spec, identity, pathOpts);
	const location = svgOverlayLocation(spec, identity, pathOpts);

	const existing = readEnvelope(location.absolutePath);
	const svg =
		existing === null
			? buildDefaultSvgString(dims.width, dims.height, rasterUrl)
			: repointEnvelopeRaster(existing, dims.width, dims.height, rasterUrl);

	// Atomic like every other media write: the client fetches this envelope as an
	// <object>, so a half-written file is a blank edit view for whoever loads it
	// during the write.
	return writeAtomically(location.absolutePath, async (temp) => {
		writeFileSync(temp, svg);
	});
}

/** The size an envelope states for its raster (the first `<image>`), or null when it states none. */
function envelopeRasterSize(content: string): { width: number; height: number } | null {
	let tag = '';
	replaceFirstHtmlTag(content, /<image\b/iy, (found) => {
		tag = found;
		return found;
	});
	const width = Number(/\swidth="([\d.]+)(?:px)?"/i.exec(tag)?.[1]);
	const height = Number(/\sheight="([\d.]+)(?:px)?"/i.exec(tag)?.[1]);
	return width > 0 && height > 0 ? { width, height } : null;
}

/** How far (relative) the proportions may differ: one pixel of rounding on a small picture. */
const ENVELOPE_ASPECT_TOLERANCE = 0.01;

/**
 * REPAIR'S HALF of the envelope size (RDA-709): records rotated or cropped before the
 * rotation refitted the envelope still show their picture letterboxed in the old frame.
 * Judged by PROPORTIONS, not pixels — a frame of the same shape at another scale displays
 * correctly, and the layers drawn in it stay where the curator put them.
 */
export async function refitStaleEnvelope(
	spec: MediaTypeSpec,
	identity: MediaIdentity,
	pathOpts: MediaPathOptions,
	rasterPath: string,
): Promise<void> {
	const content = readEnvelope(svgOverlayLocation(spec, identity, pathOpts).absolutePath);
	const framed = content === null ? null : envelopeRasterSize(content);
	if (framed === null) return;
	const actual = await getDimensions(rasterPath);
	const drift = (framed.width * actual.height) / (framed.height * actual.width) - 1;
	if (!Number.isFinite(drift) || Math.abs(drift) <= ENVELOPE_ASPECT_TOLERANCE) return;
	await createDefaultSvgFile(spec, identity, pathOpts);
}

/**
 * The envelope currently on disk, or null when there is nothing worth keeping.
 *
 * "Nothing worth keeping" is deliberately narrow: absent, unreadable, or not an
 * `<svg>` root at all. A truncated write or a stray zero-byte file is debris, not
 * scholarship, and leaving it would leave the record's edit view showing the
 * placeholder forever. Anything that IS an svg is treated as authored content.
 */
function readEnvelope(absolutePath: string): string | null {
	if (!existsSync(absolutePath)) return null;
	let content: string;
	try {
		content = readFileSync(absolutePath, 'utf8');
	} catch {
		return null;
	}
	return /<svg[\s>]/i.test(content) ? content : null;
}

/**
 * Re-point an existing envelope at the raster it should depict, keeping every
 * other node — i.e. every annotation layer — byte for byte.
 *
 * Two edits, both on the ROOT `<svg>` and the raster `<image>` only:
 *  - the raster `<image>`'s `xlink:href`/`href` (the file may have moved host or
 *    tier since the envelope was authored: this is v6 regenerate_component's own
 *    drift fix, :1999-2012, and `media/repair.ts` does the same for its sweep);
 *  - the root's `width`/`height`/`viewBox` and the raster `<image>`'s size, when
 *    the rebuilt raster is a different size than the envelope was drawn against.
 *
 * The layer coordinates are NOT rescaled. A layer is drawn in the envelope's own
 * user space, and inventing a transform for it would move a curator's marks off
 * the features they annotate — silently, and with no record of the original
 * position. A size change is reported by the viewBox alone; the marks stay where
 * they were put.
 */
export function repointEnvelopeRaster(
	content: string,
	width: number,
	height: number,
	rasterUrl: string,
): string {
	let out = content;
	// Root <svg …> attributes (the first tag only).
	out = replaceFirstHtmlTag(out, /<svg\b/iy, (tag) => {
		let next = tag;
		next = next.replace(/\swidth="[^"]*"/i, ` width="${String(width)}"`);
		next = next.replace(/\sheight="[^"]*"/i, ` height="${String(height)}"`);
		next = next.replace(/\sviewBox="[^"]*"/i, ` viewBox="0,0,${String(width)},${String(height)}"`);
		return next;
	});
	// The raster <image …>: the FIRST one, which is the envelope's raster group
	// (the default template puts it there and every editor export preserves it).
	out = replaceFirstHtmlTag(out, /<image\b/iy, (tag) => {
		let next = tag;
		next = next.replace(/\swidth="[^"]*"/i, ` width="${String(width)}"`);
		next = next.replace(/\sheight="[^"]*"/i, ` height="${String(height)}"`);
		return next;
	});
	return repointEnvelopeHref(out, rasterUrl);
}

/**
 * Re-point ONLY the raster `<image>`'s `xlink:href`/`href` (the FIRST `<image>`,
 * the envelope's raster group), every other byte kept. The href half of
 * repointEnvelopeRaster, for a caller whose raster cannot have changed size — a
 * duplicate's byte copy (duplicateSvgEnvelope) — so no dimension read is needed.
 */
export function repointEnvelopeHref(content: string, rasterUrl: string): string {
	return replaceFirstHtmlTag(content, /<image\b/iy, (tag) =>
		// A REPLACER FUNCTION (RCZ-283, the RCY-217 class): a replacement STRING expands
		// `$&`/`$'`/`$$` in the URL (initial_media_path and the stem are config/data).
		tag.replace(
			/\s(xlink:href|href)="[^"]*"/gi,
			(_match, attr: string) => ` ${attr}="${rasterUrl}"`,
		),
	);
}

/** The two records of a duplicate's envelope copy, each with its OWN record-scoped path options. */
export interface EnvelopeCopyEnds {
	source: { identity: MediaIdentity; pathOpts: MediaPathOptions };
	target: { identity: MediaIdentity; pathOpts: MediaPathOptions };
}

/**
 * A DUPLICATE'S ENVELOPE (T1-22 / OX3,
 * `engineering/wire_contract/WC-2026-11-12-duplicate-image-svg-envelope.md`).
 * The clone's media files are a byte copy, but the envelope is no file slot
 * (managedFileSlots): it names its record's raster inside, so it is REBUILT for
 * the clone, never copied as is — before this, the clone got none at all and its
 * edit view showed the placeholder (PHP gave it the default one through
 * regenerate_component). Three sources, in this order:
 *
 *  1. the SOURCE's envelope ON DISK — it is what the record displays, and the
 *     repair sweep repoints the file, never `svg_file_data`; a default
 *     (never-annotated) envelope exists only there;
 *  2. the source item's `svg_file_data` — the envelope file was lost, the
 *     client's rendered drawing survives in the row;
 *  3. neither — the DEFAULT envelope sized from the clone's raster
 *     (createDefaultSvgFile, the PHP regenerate parity).
 *
 * 1 and 2 keep every layer (WC-2026-08-09: a derivative pass never destroys what
 * a person authored) and only re-point the raster href at the CLONE's raster —
 * href only: the raster is a byte copy, its size cannot have changed. They are
 * written through writeSvgEnvelope, the ONE envelope write door (atomic,
 * confined, size cap, ENVELOPE_REFUSALS): a hostile planted payload is refused
 * there, loudly, and the caller turns the throw into a verdict.
 *
 * Nothing is written for a clone that holds no media file (policy 2026-10-23:
 * no wrapper for an empty record — the retireOverlayIfNoMediaFiles rule). Answers
 * the written path (null = nothing written) and the content written from 1/2
 * (null for the default) — the clone's `svg_file_data` is that content, so its
 * row names its own raster, never the source's.
 */
export async function duplicateSvgEnvelope(
	spec: MediaTypeSpec,
	ends: EnvelopeCopyEnds,
	svgFileData: string | null,
): Promise<{ path: string | null; content: string | null }> {
	if (spec.model !== 'component_image') return { path: null, content: null };
	const { source, target } = ends;
	if (!identityHasMediaFiles(spec, target.identity, target.pathOpts)) {
		return { path: null, content: null };
	}
	const authored =
		readEnvelope(svgOverlayLocation(spec, source.identity, source.pathOpts).absolutePath) ??
		svgFileData;
	if (authored === null) {
		return {
			path: await createDefaultSvgFile(spec, target.identity, target.pathOpts),
			content: null,
		};
	}
	const content = repointEnvelopeHref(
		authored,
		defaultRasterUrl(spec, target.identity, target.pathOpts),
	);
	return {
		path: await writeSvgEnvelope(spec, target.identity, target.pathOpts, content),
		content,
	};
}

// ---------------------------------------------------------------------------
// Persisting the client's annotation layers
// ---------------------------------------------------------------------------

/**
 * A cap on an envelope, in bytes. It is a drawing over one image, not a corpus —
 * 8 MB is orders of magnitude more than any real layer set and still small enough
 * that a runaway export cannot fill a media volume one save at a time.
 */
const MAX_ENVELOPE_BYTES = 8 * 1024 * 1024;

/**
 * SVG CONSTRUCTS AN ENVELOPE MAY NOT CARRY — the table now lives in ./svg_safety.ts,
 * because the SERVING side needs the same list: the generated Apache/nginx rules and
 * the Bun media route decide from it which SVG population a file belongs to. Two hand
 * -written copies of a security rule drift, and the drift is invisible.
 *
 * The verdict stays DIFFERENT per consumer and that is deliberate: here each entry is
 * REFUSED, not stripped. The envelope is the one file under the media root whose bytes
 * come from a CLIENT (`svg_file_data`, exported by the vector editor); a drawing export
 * contains none of these, so a match means the payload is not what it claims to be —
 * and silently deleting part of an operator's save is exactly the "plausible-but-narrowed
 * result" this codebase forbids. The write fails, loudly, and `lib_data` (the layer
 * source of truth) is untouched either way. The UPLOAD path, by contrast, only notices
 * them: refusing a curator's SVG would be data loss, and the serving-side quarantine is
 * what makes it inert.
 */

/**
 * Persist the vector-editor's SVG string as the record's envelope (PHP
 * component_image::save → create_svg_file, class.component_image.php:119-133).
 *
 * The client's `update_draw_data` / `vector_editor.save_data` put BOTH halves in
 * the saved item: `lib_data` (the layers as JSON — the source of truth, which the
 * editor reloads from) and `svg_file_data` (the same drawing already rendered).
 * Only the first was ever stored: the rendered overlay had no server writer at
 * all, so the annotations existed in the database and nowhere the image itself was
 * shown. This is that writer.
 *
 * Atomic, confined to the media root, and gated by ENVELOPE_REFUSALS above.
 * The verdict and the disk write are two steps (prepareSvgEnvelope /
 * writePreparedSvgEnvelope) so the save chokepoint can judge BEFORE its row
 * write and publish only AFTER its COMMIT (RCX-049 / RCY-043); this one-shot
 * form is for a caller with no transaction to follow.
 */
export async function writeSvgEnvelope(
	spec: MediaTypeSpec,
	identity: MediaIdentity,
	pathOpts: MediaPathOptions,
	svgString: string,
): Promise<string> {
	return writePreparedSvgEnvelope(prepareSvgEnvelope(spec, identity, pathOpts, svgString));
}

/** An envelope JUDGED admissible and addressed, not yet on disk. */
export interface PreparedSvgEnvelope {
	readonly absolutePath: string;
	readonly svgString: string;
}

/**
 * THE ENVELOPE VERDICT — every refusal writeSvgEnvelope makes (model, empty,
 * cap, root element, ENVELOPE_REFUSALS + the structural parse), and the path
 * the file would take. Touches no file: a refused payload fails the save with
 * nothing on disk and nothing in the row.
 */
export function prepareSvgEnvelope(
	spec: MediaTypeSpec,
	identity: MediaIdentity,
	pathOpts: MediaPathOptions,
	svgString: string,
): PreparedSvgEnvelope {
	if (spec.model !== 'component_image') {
		const reason = `svg envelope: only component_image has one (got ${spec.model})`;
		throw new DedaloError('media.unsupported_operation', {
			message: reason,
			publicMessage: reason,
		});
	}
	assertEnvelopePayload(svgString);
	return { absolutePath: svgOverlayLocation(spec, identity, pathOpts).absolutePath, svgString };
}

/** The payload refusals of prepareSvgEnvelope (shape, cap, root, active content). */
function assertEnvelopePayload(svgString: string): void {
	if (typeof svgString !== 'string' || svgString.trim() === '') {
		throw new DedaloError('request.invalid_data', { message: 'svg envelope: empty payload' });
	}
	if (Buffer.byteLength(svgString, 'utf8') > MAX_ENVELOPE_BYTES) {
		const reason = `svg envelope: payload is larger than the ${String(MAX_ENVELOPE_BYTES)} byte cap`;
		throw new DedaloError('media.too_large', { message: reason, publicMessage: reason });
	}
	if (!/^\s*<svg[\s>]/i.test(svgString)) {
		throw new DedaloError('request.invalid_data', {
			message: 'svg envelope: payload does not start with an <svg> root element',
		});
	}
	assertEnvelopeContent(svgString);
}

/** The active-content refusals: the spelling table first (cheap), then THE structural law (RCX-095): the parse. */
function assertEnvelopeContent(svgString: string): void {
	const spelled = ENVELOPE_REFUSALS.find(({ pattern }) => pattern.test(svgString))?.what;
	const what = spelled ?? svgEnvelopeRefusal(svgString);
	if (what != null) {
		// PUBLIC: `what` is the refusal tables' own English, never the payload.
		const reason = `svg envelope: refused — the payload carries ${what}. An annotation overlay is drawing markup only; nothing was written and the layer data in lib_data is unchanged`;
		throw new DedaloError('media.upload_rejected', { message: reason, publicMessage: reason });
	}
}

/** Put a judged envelope on disk (atomic temp + rename, confined to the media root). */
export function writePreparedSvgEnvelope(envelope: PreparedSvgEnvelope): Promise<string> {
	return writeAtomically(envelope.absolutePath, async (temp) => {
		writeFileSync(temp, envelope.svgString);
	});
}

/**
 * The `svg_file_data` a saved component_image item carries, or null. The key is a
 * TEMPORAL CONTAINER (PHP's word): the client ships it inside the item so the
 * drawing needs no second round trip, and the SAVE PATH is what turns it into a
 * file. Exported so the save chokepoint reads it through one definition rather
 * than by string-matching a key it does not own.
 */
export function svgFileDataOf(item: unknown): string | null {
	if (item === null || typeof item !== 'object') return null;
	const value = (item as { svg_file_data?: unknown }).svg_file_data;
	return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/**
 * THE SAVE-SIDE WIRING of the functions above — called from the record-write
 * chokepoint (`section_record/record_write.ts`, §4) for every write it performs
 * that carries a `media` bag, so EVERY save door reaches it: the client API,
 * the MCP tools, the agent change-plan, the CSV/media imports, the Time Machine
 * restores.
 *
 * It is the port of PHP `component_image::save()`
 * (class.component_image.php:119-133), which iterates the component's data and
 * calls `create_svg_file($data_item->svg_file_data)` for every item carrying the
 * key — on EVERY save of the component, not only when the drawing changed. PHP
 * wrote the file BEFORE `parent::save()`; this engine splits the two halves
 * (RCX-049 / RCY-043): the VERDICT runs here, before the row write, so a refused
 * payload still fails the save with nothing written; the FILE is written by the
 * caller only once the row write COMMITS (registerCommitAction). A write that
 * rolls back — a Time Machine dry run, a refusal after this step, a caller's own
 * rollback — never touches the overlay, which PHP's order (and this engine's
 * until 2026-12-13) did: the old drawing replaced the live overlay while the row
 * kept the live layers.
 *
 * A write of anything other than the `media` column, of a non-image media
 * component, or of items with no `svg_file_data`, prepares nothing — which is
 * the overwhelming majority of writes, and why the caller checks the column
 * before importing this module at all.
 */
export async function prepareSvgEnvelopesForKeys(
	target: { sectionTipo: string; sectionId: number },
	writes: readonly { column: string; key: string; value: unknown }[],
	record?: Record<string, unknown>,
): Promise<PreparedSvgEnvelope[]> {
	const prepared: PreparedSvgEnvelope[] = [];
	for (const write of writes) {
		if (write.column !== 'media' || !Array.isArray(write.value)) continue;
		prepared.push(...(await prepareComponentEnvelopes(target, write.key, write.value, record)));
	}
	return prepared;
}

/** One media key's envelopes (a component_image's items carrying `svg_file_data`), judged. */
async function prepareComponentEnvelopes(
	target: { sectionTipo: string; sectionId: number },
	componentTipo: string,
	items: readonly unknown[],
	record: Record<string, unknown> | undefined,
): Promise<PreparedSvgEnvelope[]> {
	const model = await getModelByTipo(componentTipo);
	const spec = model === 'component_image' ? mediaTypeOf(model) : null;
	if (spec === null) return [];
	const drawn = items.filter((item) => svgFileDataOf(item) !== null);
	if (drawn.length === 0) return [];
	// Resolved once per component, and ONLY when there is something to write: it
	// reads the ontology and (for `additional_path`) the record — the columns a
	// whole-record write LEAVES when it names them (its bucket sibling may be one
	// of them), else the stored row.
	const pathOpts = await resolveMediaPathOptions(
		componentTipo,
		target.sectionTipo,
		target.sectionId,
		record === undefined
			? {}
			: { record: recordFromColumns(target.sectionTipo, target.sectionId, record) },
	);
	// A translatable media component stores one item per lang and each has its own
	// identifier on disk (the same fan-out the delete walk makes); the envelope
	// belongs to the item's own lang.
	return drawn.map((item) =>
		prepareSvgEnvelope(
			spec,
			{
				componentTipo,
				sectionTipo: target.sectionTipo,
				sectionId: target.sectionId,
				lang: (item as { lang?: string } | null)?.lang ?? null,
			},
			pathOpts,
			svgFileDataOf(item) as string,
		),
	);
}

/**
 * The `base_svg_url` the read emits (PHP get_base_svg_url(test_file=true)):
 * the envelope URL when the file exists, else null (the client then shows the
 * placeholder). URL = DEDALO_MEDIA_URL + the svg relative path.
 */
export function baseSvgUrl(
	spec: MediaTypeSpec,
	identity: MediaIdentity,
	pathOpts: MediaPathOptions,
): string | null {
	if (spec.model !== 'component_image') return null;
	const location = svgOverlayLocation(spec, identity, pathOpts);
	// Versioned by the FILE (url_version.ts): layer saves rewrite the envelope without
	// touching files_info, so the stat is the only honest version.
	const version = fileVersionToken(location.absolutePath);
	if (version === null) return null;
	// Media web base (NOT the relative literal): the envelope is fetched by the
	// BROWSER, so it must point at wherever media is actually served. The href
	// EMBEDDED in the envelope file (defaultRasterUrl) stays relative on purpose
	// — it resolves against the envelope's own fetch origin, keeping the
	// persisted file host-portable.
	return `${config.media.webBase}${location.relativePath}?dv=${version}`;
}

/**
 * Whether ANY file of this identity exists on disk — every quality × extension
 * the type manages, thumb included, through `managedFileSlots` (the ONE census
 * behind duplicate, record-delete and record-restore).
 */
export function identityHasMediaFiles(
	spec: MediaTypeSpec,
	identity: MediaIdentity,
	pathOpts: MediaPathOptions,
): boolean {
	return managedFileSlots(spec, pathOpts).some(([quality, extension]) =>
		existsSync(buildMediaLocation(spec, identity, quality, extension, pathOpts).absolutePath),
	);
}

/**
 * THE ENVELOPE OUTLIVES EVERY QUALITY FILE (policy 2026-10-23). It is retired —
 * moved, never unlinked (No-hard-delete law) — to the `svg/…/deleted/` folder
 * only when the record holds NO file at all: not the masters, not the thumb, not
 * an alternate twin. Deleting ONE quality (even the default one) leaves the
 * record with a picture somewhere, and the envelope is its wrapper.
 *
 * PHP unlinked it as soon as the default quality was removed
 * (`component_image::remove_component_media_files :1643-1658`); that is NOT the
 * rule here — the reported defect is that removing every file left the wrapper
 * loading with a dead `<image>` href and the browser painted a broken-image icon
 * inside it (MEASURED on rsc29_rsc170_463937).
 */
export function retireOverlayIfNoMediaFiles(
	spec: MediaTypeSpec,
	identity: MediaIdentity,
	pathOpts: MediaPathOptions,
): string | null {
	if (spec.model !== 'component_image') return null;
	if (identityHasMediaFiles(spec, identity, pathOpts)) return null;
	const overlay = svgOverlayLocation(spec, identity, pathOpts);
	if (!existsSync(overlay.absolutePath)) return null;
	return moveToDeleted(overlay.absolutePath, { mediaRoot: pathOpts.mediaRoot, owner: identity });
}

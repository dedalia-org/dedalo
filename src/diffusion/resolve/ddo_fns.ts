/**
 * Custom ddo fns — the publication fns the numisdata domain configures on
 * dd1190 field nodes (DIFFUSION_SPEC §4.1 stage D, custom-fn dispatch):
 *
 * - parse_tag_to_html   (PHP diffusion/class.diffusion_fn.php :367-404): a
 *   text_area value with Dédalo tags ([svg..], [geo..], [note..], …) rendered
 *   to publication HTML via TR::add_tag_img_on_the_fly (shared/class.TR.php
 *   :254-437), then html_entity_decode'd by the component_text_area
 *   get_diffusion_data override (class.component_text_area.php :2441-2453);
 * - get_geojson_data    (PHP class.component_text_area.php :1612-1665 +
 *   build_geolocation_data :1697-1830 + component_geolocation::
 *   get_diffusion_value_as_geojson :362-433): the PAIRED component_geolocation
 *   lib_data layers as [{layer_id, text:'', layer_data}] — the single-point
 *   lat/lon fallback included;
 * - get_geolocation_data (PHP class.component_text_area.php :1670-1673 =
 *   build_geolocation_data(false) :1696-1830): the SAME paired lib_data
 *   layers, each layer's features flattened to {type, lon, lat} — NO point
 *   fallback (only the geojson variant has one);
 * - get_diffusion_iconography (PHP class.component_portal.php :477-529): the
 *   3-level portal walk (record → scene records → inner autocomplete_hi terms)
 *   joined per lang with the ddo separators.
 *
 * Everything here is PURE (no I/O) except parse_tag_to_html's svg marks, whose
 * URL is the locator's media path (core media/tag_locator.ts — ontology reads,
 * plus one record read where `additional_path` is declared). The resolver reads
 * the matrix slices and resolves terms/ontology pairs, this module owns the
 * byte-level shaping.
 */

// The tag→HTML converter LIVES IN CORE (the list emit hook needs it and core
// must never import src/diffusion/**); re-exported here so diffusion consumers
// keep their historical import site.
import {
	createSvgTagPathMemo,
	renderTagsWithResolvedSvg,
	type SvgTagPathMemo,
	type SvgTagReachable,
	type TagRenderOptions,
	withholdRefusedTagAddresses,
} from '../../core/components/component_text_area/tag_html.ts';
import { isJsonObject } from '../../core/concepts/guards.ts';
import { hasDrawnFeatures } from '../../core/geo/drawn_features.ts';
import { decodeHtmlEntities } from './default_value.ts';
import { withholdEncodedMarkAddresses } from './encoded_marks.ts';
import {
	hasCoordinate,
	isStudioDefault,
	phpNumberFormat16RoundTrip,
	toCoordinate,
} from './geo_coordinate.ts';

// ---------------------------------------------------------------------------
// parse_tag_to_html — TR::add_tag_img_on_the_fly twin (moved to
// src/core/components/component_text_area/tag_html.ts)
// ---------------------------------------------------------------------------

export {
	addTagImgOnTheFly,
	createSvgTagPathMemo,
	type SvgTagLocator,
	type SvgTagPathMemo,
	type SvgTagReachable,
	type TagRenderOptions,
} from '../../core/components/component_text_area/tag_html.ts';

/**
 * The full parse_tag_to_html value transform for ONE stored text value: tags
 * to HTML, then the component_text_area get_diffusion_data override's
 * html_entity_decode (class.component_text_area.php :2441-2453) over its TEXT
 * runs (RCY-024 review: never inside an attribute value) — MARKUP-SAFE since
 * RCX-041 (decodeHtmlEntities): `& < > " '` keep
 * their entity, so the decode can no longer undo the SEC-028 attribute
 * escaping (PHP's could: a payload's `"` ended data-data and opened an
 * attribute of the editor's choosing on the public site) nor turn stored
 * `&lt;…&gt;` text into a live element.
 */
export async function parseTagValueToHtml(
	raw: string,
	memo: SvgTagPathMemo = createSvgTagPathMemo(),
	options: Omit<TagRenderOptions, 'svgUrl'> & { storedEntities?: boolean } = {},
	reachable?: SvgTagReachable,
): Promise<string> {
	// PUBLISHED audience: svg glyphs root on `/dedalo/<mediaDir>`, never on the
	// application's origin (WC-042); the path is the locator's full media path
	// (T0-10). `memo` is the run's (RunContext.svgTagPathMemo) — a bare call gets
	// a throwaway one. `reachable` = the run's DIFF-C frontier (RCY-242 class): a
	// glyph record the run's principal may not read is never read, src="".
	const { storedEntities, ...renderOptions } = options;
	// A mark stored encoded is judged BEFORE the render, whatever the entities option does later.
	const judged = reachable === undefined ? raw : await withholdEncodedMarkAddresses(raw, reachable);
	const rendered = await renderTagsWithResolvedSvg(
		judged,
		{ audience: 'published', frontier: reachable },
		memo,
		renderOptions,
	);
	// `entities: "stored"`: `&nbsp;` goes out as written, not as its character
	// (WC-2026-12-06-published-text-area-entities, addendum).
	const html = storedEntities === true ? rendered : decodeHtmlEntities(rendered);
	// The decode can make an ENCODED mark (`&#91;person-…&#93;`) a live one the
	// render never met: on the gated tier it passes the raw-text door too, the
	// decision publicPublicationValue takes on decoded text (review round 2 F4).
	return reachable === undefined ? html : withholdRefusedTagAddresses(html, reachable);
}

// ---------------------------------------------------------------------------
// get_geojson_data — build_geolocation_data(geojson=true) + point fallback
// ---------------------------------------------------------------------------

/** One published geo layer (v5 diffusion format: text is ALWAYS ''). */
export interface GeojsonLayer {
	layer_id: unknown;
	text: '';
	layer_data: unknown;
}

/** A stored component_geolocation item ({id, alt, lat, lon, zoom, lib_data}). */
export interface StoredGeolocationItem {
	lat?: unknown;
	lon?: unknown;
	lib_data?: { layer_id?: unknown; layer_data?: unknown }[] | null;
	[extra: string]: unknown;
}

/**
 * component_geolocation::get_diffusion_value_as_geojson (PHP :362-433) as a
 * layer list: the single-point FeatureCollection built from the stored
 * lat/lon. Returns [] when there is no point to build.
 *
 * DIVERGES from the PHP oracle by law, not by accident:
 * - no sentinel. The Valencia pair PHP treated as "no location set" is an
 *   ordinary coordinate; the client no longer fabricates a camera position
 *   into the stored value, so absence is representable directly;
 * - absence is structural (geo_coordinate.ts): PHP's `!empty()` coerced
 *   ''/null to the literal 0 and published Greenwich. Only a real coordinate
 *   publishes now, and 0 is one.
 *
 * Number formatting parity is unchanged: PHP number_format((float)$v,16,'.','')
 * is within half-ulp of the double, so the JSON round-trip reproduces the
 * original number — Number() + JSON.stringify is the byte-equivalent.
 */
export function geojsonPointFallbackLayers(
	item: StoredGeolocationItem | undefined,
): GeojsonLayer[] {
	if (item === undefined || item === null) return [];
	if (!hasCoordinate(item.lat) || !hasCoordinate(item.lon)) return [];
	// The STUDIO DEFAULT never publishes: it is the factory map position the v6
	// client wrote on save, not a position anyone chose. Absence and the default
	// are the only two refusals — 0 is a real coordinate (see geo_coordinate.ts).
	if (isStudioDefault(toCoordinate(item.lat), toCoordinate(item.lon))) return [];
	// Key order is the PHP JSON literal's: type, properties, geometry.
	return [
		{
			layer_id: 1,
			text: '',
			layer_data: {
				type: 'FeatureCollection',
				features: [
					{
						type: 'Feature',
						properties: {},
						geometry: {
							type: 'Point',
							coordinates: [
								phpNumberFormat16RoundTrip(toCoordinate(item.lon)),
								phpNumberFormat16RoundTrip(toCoordinate(item.lat)),
							],
						},
					},
				],
			},
		},
	];
}

/**
 * component_text_area::get_geojson_data (:1612-1665): the paired
 * component_geolocation's lib_data layers kept VERBATIM as
 * [{layer_id, text:'', layer_data}] (build_geolocation_data geojson=true,
 * :1765-1799 — text is always '', v5 diffusion format parity); when no layer
 * carries a drawn feature, the single-point fallback above (drawn_features.ts:
 * the three geo publication paths agree), unless the ddo refuses it
 * (`point_fallback: "omit"`, WC-2026-12-24-diffusion-geojson-drawn-only). [] when nothing resolves.
 */
export function buildGeojsonLayers(
	geoItems: unknown[] | null,
	pointFallback = true,
): GeojsonLayer[] {
	const first = firstGeolocationItem(geoItems);
	if (hasDrawnFeatures(first?.lib_data)) {
		return libDataOf(first).map((layer) => ({
			layer_id: layer?.layer_id ?? null,
			text: '' as const,
			layer_data: layer?.layer_data ?? null,
		}));
	}
	return pointFallback ? geojsonPointFallbackLayers(first) : [];
}

/** One flattened feature of a v5 geolocation layer (PHP build_geolocation_data(false)). */
export interface GeolocationPoint {
	type: unknown;
	lon: unknown;
	lat: unknown;
}

/**
 * What a shape that is not a Point publishes: 'point' = its representative point
 * (default, C15); 'coordinates' = the ddo option `geometry: "coordinates"`, the
 * first two members of its coordinates as v6 copied them — a Polygon's outer ring
 * under `lon` and null under `lat`. For a consumer already built on that shape
 * (WC-2026-11-13-geolocation-representative-point, addendum 2026-12-24).
 */
export type GeolocationGeometry = 'point' | 'coordinates';

/** One published v5 geolocation layer: features flattened, text ALWAYS ''. */
export interface GeolocationLayer {
	layer_id: unknown;
	text: '';
	layer_data: GeolocationPoint[];
}

/**
 * component_text_area::get_geolocation_data (:1670-1673) =
 * build_geolocation_data(false) (:1696-1830): per lib_data layer of the paired
 * geolocation's FIRST item, `{layer_id, text:'', layer_data}` where layer_data
 * is one `{type, lon, lat}` per feature that HAS a geometry. A Point copies
 * `geometry.coordinates[0]` / `[1]` verbatim (no number formatting: PHP
 * formats nothing here). Any OTHER geometry publishes its REPRESENTATIVE
 * POINT (owner C15 2026-11-13, WC-2026-11-13-geolocation-representative-point;
 * PHP copied the same two members, so a Polygon published its outer RING under
 * `lon` and null under `lat` — wrong data, not a contract): see
 * representativePoint. `features` not an array → []. NO point fallback: empty
 * data / no lib_data → [].
 */
export function buildGeolocationLayers(
	geoItems: unknown[] | null,
	geometry: GeolocationGeometry = 'point',
): GeolocationLayer[] {
	return libDataOf(firstGeolocationItem(geoItems)).map((layer) => ({
		layer_id: layer?.layer_id ?? null,
		text: '' as const,
		layer_data: flattenLayerFeatures(layer?.layer_data, geometry),
	}));
}

/** PHP `$component_geolocation_data[0]` — the one stored item both variants read. */
function firstGeolocationItem(geoItems: unknown[] | null): StoredGeolocationItem | undefined {
	return (geoItems ?? [])[0] as StoredGeolocationItem | undefined;
}

/** The item's lib_data layers; anything but a non-empty array reads as none (PHP empty()). */
function libDataOf(
	item: StoredGeolocationItem | undefined,
): { layer_id?: unknown; layer_data?: unknown }[] {
	const libData = item?.lib_data;
	return Array.isArray(libData) ? libData : [];
}

/** PHP build_geolocation_data(false) feature loop (:1771-1782) + the C15 representative point. */
function flattenLayerFeatures(
	layerData: unknown,
	outline: GeolocationGeometry,
): GeolocationPoint[] {
	const features = isJsonObject(layerData) ? layerData.features : undefined;
	if (!Array.isArray(features)) return [];
	const points: GeolocationPoint[] = [];
	for (const feature of features) {
		const point = featurePoint(feature, outline);
		if (point !== null) points.push(point);
	}
	return points;
}

/** One feature's published point; null when it has no geometry. */
function featurePoint(feature: unknown, outline: GeolocationGeometry): GeolocationPoint | null {
	// PHP isset($feature->geometry): present and not null.
	const geometry = isJsonObject(feature) ? feature.geometry : undefined;
	if (geometry === undefined || geometry === null) return null;
	const shape = isJsonObject(geometry) ? geometry : {};
	const type = shape.type ?? null;
	const position = publishedPosition(type, shape.coordinates, outline);
	return { type, lon: position[0] ?? null, lat: position[1] ?? null };
}

/** The lon/lat pair a geometry publishes: its own first two members, or its representative point. */
function publishedPosition(
	type: unknown,
	coordinates: unknown,
	outline: GeolocationGeometry,
): readonly unknown[] {
	if (type === 'Point' || outline === 'coordinates') {
		return Array.isArray(coordinates) ? coordinates : [];
	}
	return representativePoint(type, coordinates) ?? [];
}

/** A GeoJSON position with numeric lon/lat (further members ignored). */
type LonLat = [number, number];

/**
 * THE REPRESENTATIVE POINT of a non-Point geometry (owner C15): one `[lon, lat]`
 * standing for the shape in a flat `{type, lon, lat}` cell —
 *   Polygon       the area centroid of its OUTER ring (shoelace formula; holes
 *                 ignored — they do not move where the shape "is");
 *   MultiPolygon  the centroid of its LARGEST outer ring (by absolute area);
 *   LineString    the midpoint OF THE PATH — the position half the path's
 *                 length along it (a vertex average would leave the line on a
 *                 bend-heavy path);
 *   degenerate / any other type (MultiPoint, MultiLineString, …)
 *                 the centre of the bounding box over every numeric position;
 *   no numeric position at all → null (never a fabricated 0,0 — the GEO LAW).
 * Never throws: an ontology-shaped value the rules cannot read is absence.
 */
function representativePoint(type: unknown, coordinates: unknown): LonLat | null {
	const positions = numericPositions(coordinates);
	if (positions.length === 0) return null;
	if (type === 'Polygon') {
		const ring = Array.isArray(coordinates) ? ringPositions(coordinates[0]) : [];
		return ringCentroid(ring) ?? bboxCentre(positions);
	}
	if (type === 'MultiPolygon' && Array.isArray(coordinates)) {
		let best: { ring: LonLat[]; area: number } | null = null;
		for (const polygon of coordinates) {
			const ring = Array.isArray(polygon) ? ringPositions(polygon[0]) : [];
			const area = Math.abs(signedArea(ring));
			if (best === null || area > best.area) best = { ring, area };
		}
		return (best === null ? null : ringCentroid(best.ring)) ?? bboxCentre(positions);
	}
	if (type === 'LineString')
		return pathMidpoint(ringPositions(coordinates)) ?? bboxCentre(positions);
	return bboxCentre(positions);
}

/** One list of positions, non-numeric members dropped. */
function ringPositions(raw: unknown): LonLat[] {
	if (!Array.isArray(raw)) return [];
	const out: LonLat[] = [];
	for (const position of raw) {
		if (Array.isArray(position) && isFiniteNumber(position[0]) && isFiniteNumber(position[1])) {
			out.push([position[0], position[1]]);
		}
	}
	return out;
}

/** Every numeric position anywhere under `coordinates` (nested to any depth). */
function numericPositions(raw: unknown): LonLat[] {
	if (!Array.isArray(raw)) return [];
	if (isFiniteNumber(raw[0]) && isFiniteNumber(raw[1])) return [[raw[0], raw[1]]];
	const out: LonLat[] = [];
	for (const member of raw) out.push(...numericPositions(member));
	return out;
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value);
}

/**
 * A ring seen from its own first vertex. The shoelace sums subtract products of the coordinates: on
 * absolute degrees (products ~10³, area of a 5 m trench ~10⁻⁹) nothing but rounding noise is left,
 * and the "centroid" landed up to kilometres away (RDA-551). From a local origin the products are as
 * small as the shape.
 */
function localRing(ring: LonLat[]): { origin: LonLat; local: LonLat[] } {
	const origin = ring[0] ?? [0, 0];
	return { origin, local: ring.map(([x, y]) => [x - origin[0], y - origin[1]]) };
}

/** Below this share of its own bounding box a ring encloses nothing (double rounding is ~1e-16). */
const DEGENERATE_AREA_RATIO = 1e-12;

/** Twice the signed area of a closed or open ring (shoelace), from a local origin. */
function signedArea(ring: LonLat[]): number {
	const { local } = localRing(ring);
	let sum = 0;
	for (let index = 0; index < local.length; index++) {
		const [x1, y1] = local[index] as LonLat;
		const [x2, y2] = local[(index + 1) % local.length] as LonLat;
		sum += x1 * y2 - x2 * y1;
	}
	return sum;
}

/**
 * The area centroid of a ring; null when the ring is degenerate: an area that is nothing beside the
 * ring's own extent (a line drawn back over itself), or a centroid outside the ring's bounding box —
 * the two signs of a sum that is rounding noise. Judged RELATIVE to the shape: an absolute epsilon
 * is a 1 m² threshold in degrees.
 */
function ringCentroid(ring: LonLat[]): LonLat | null {
	if (ring.length < 3) return null;
	const { origin, local } = localRing(ring);
	const area2 = signedArea(ring);
	const box = extentOf(local);
	const extent = (box.maxX - box.minX) * (box.maxY - box.minY);
	if (Math.abs(area2) <= extent * DEGENERATE_AREA_RATIO) return null;
	let cx = 0;
	let cy = 0;
	for (let index = 0; index < local.length; index++) {
		const [x1, y1] = local[index] as LonLat;
		const [x2, y2] = local[(index + 1) % local.length] as LonLat;
		const cross = x1 * y2 - x2 * y1;
		cx += (x1 + x2) * cross;
		cy += (y1 + y2) * cross;
	}
	const x = cx / (3 * area2);
	const y = cy / (3 * area2);
	if (x < box.minX || x > box.maxX || y < box.minY || y > box.maxY) return null;
	return [origin[0] + x, origin[1] + y];
}

/** The position half the path's length along it; null for a zero-length path. */
function pathMidpoint(path: LonLat[]): LonLat | null {
	if (path.length === 1) return path[0] as LonLat;
	let total = 0;
	for (let index = 1; index < path.length; index++) {
		total += distance(path[index - 1] as LonLat, path[index] as LonLat);
	}
	if (total === 0) return null;
	let remaining = total / 2;
	for (let index = 1; index < path.length; index++) {
		const from = path[index - 1] as LonLat;
		const to = path[index] as LonLat;
		const segment = distance(from, to);
		if (remaining <= segment) {
			const ratio = segment === 0 ? 0 : remaining / segment;
			return [from[0] + (to[0] - from[0]) * ratio, from[1] + (to[1] - from[1]) * ratio];
		}
		remaining -= segment;
	}
	return path[path.length - 1] as LonLat;
}

function distance(a: LonLat, b: LonLat): number {
	return Math.hypot(b[0] - a[0], b[1] - a[1]);
}

/** The centre of the bounding box over the positions (one position = itself). */
function bboxCentre(positions: LonLat[]): LonLat | null {
	if (positions.length === 0) return null;
	const { minX, minY, maxX, maxY } = extentOf(positions);
	return [(minX + maxX) / 2, (minY + maxY) / 2];
}

/** The bounding box over the positions. */
function extentOf(positions: LonLat[]): { minX: number; minY: number; maxX: number; maxY: number } {
	let minX = Number.POSITIVE_INFINITY;
	let minY = Number.POSITIVE_INFINITY;
	let maxX = Number.NEGATIVE_INFINITY;
	let maxY = Number.NEGATIVE_INFINITY;
	for (const [x, y] of positions) {
		minX = Math.min(minX, x);
		maxX = Math.max(maxX, x);
		minY = Math.min(minY, y);
		maxY = Math.max(maxY, y);
	}
	return { minX, minY, maxX, maxY };
}

// ---------------------------------------------------------------------------
// get_diffusion_iconography — separators + join semantics
// ---------------------------------------------------------------------------

/** What the ddo_map says of an iconography field (separators: PHP defaults, class.component_portal.php :479-482). */
export interface IconographyOptions {
	/** The component of the scene that holds the terms. */
	innerTipo: string;
	/**
	 * Where innerTipo comes from: the `chain` (the one step below the portal), the inherited
	 * `default` (the ddo_map has no such step), or nowhere — `unreadable`: other steps than one
	 * component below the portal, which the field refuses (iconographyTermsOf).
	 */
	inner: 'chain' | 'default' | 'unreadable';
	termSeparator: string;
	fieldsSeparator: string;
	sceneSeparator: string;
}

/**
 * THE ONE INSTALL-NAMED CONSTANT IN THE ENGINE, and it is inherited, not chosen.
 *
 * PHP's component_portal (:479-482) defaults the inner component to this literal —
 * a component of the `numisdata` installation, meaningful nowhere else.
 *
 * It is NOT a rare case: 50 shipped nodes use `get_diffusion_iconography` and none
 * says which component holds the terms (RDA-118). For one of them the default is the
 * right component; for the others it is not a component of the linked section, so the
 * field can never resolve. The resolver therefore asks whether the component belongs
 * to the scene's section and FAILS the field when it does not (iconographyTermsOf) —
 * it never publishes the empty answer.
 *
 * The constant stays only for the one node that relies on it: dropping it before that
 * node's ddo_map carries the step on the master ontology would stop its publication.
 * After that, this constant and the baseline entry naming it both go.
 */
const PHP_DEFAULT_INNER_RELATION = 'numisdata722';

type RawDdo = Record<string, unknown>;

/** The inner component as the ddo_map writes it: every step that is not the portal's own. */
function innerComponentOf(
	portal: RawDdo | undefined,
	steps: readonly RawDdo[],
): Pick<IconographyOptions, 'innerTipo' | 'inner'> {
	const [step] = steps;
	if (step === undefined) return { innerTipo: PHP_DEFAULT_INNER_RELATION, inner: 'default' };
	const below = typeof step.tipo === 'string' && step.parent === portal?.tipo;
	if (steps.length > 1 || !below) return { innerTipo: '', inner: 'unreadable' };
	return { innerTipo: step.tipo as string, inner: 'chain' };
}

const separatorOf = (value: unknown, fallback: string): string =>
	typeof value === 'string' ? value : fallback;

/**
 * The fn's reading of its field's ddo_map: the portal ddo carries the fn and the separators,
 * the step below it names the component of the scene that holds the terms
 * (WC-2026-12-23-diffusion-iconography-chain; PHP named it in an `inner_relation` option).
 */
export function iconographyOptionsOf(ddoMap: readonly RawDdo[]): IconographyOptions {
	const portal = ddoMap.find((ddo) => ddo?.fn === 'get_diffusion_iconography');
	return {
		...innerComponentOf(
			portal,
			ddoMap.filter((ddo) => ddo !== portal),
		),
		termSeparator: separatorOf(portal?.term_separator, ' | '),
		fieldsSeparator: separatorOf(portal?.fields_separator, ', '),
		sceneSeparator: separatorOf(portal?.scene_separator, ' | '),
	};
}

/**
 * The per-lang join (PHP :503-521): within a term the resolved value list is
 * imploded by term_separator (a null term value still contributes its EMPTY
 * string — PHP `!empty([null])` is true and `implode` of [null] is ''); terms
 * of one scene join by fields_separator (scenes with NO terms are skipped);
 * scenes join by scene_separator. Null when no scene produced anything.
 */
export function joinIconographyScenes(
	sceneTermValues: (string | null)[][],
	options: IconographyOptions,
): string | null {
	const scenes: string[] = [];
	for (const termValues of sceneTermValues) {
		const terms: string[] = [];
		for (const value of termValues) {
			// get_locator_value always returns a one-element array here
			// (show_parents=false): implode(term_sep, [v]) === v ?? ''.
			terms.push(value ?? '');
		}
		if (terms.length > 0) scenes.push(terms.join(options.fieldsSeparator));
	}
	return scenes.length > 0 ? scenes.join(options.sceneSeparator) : null;
}

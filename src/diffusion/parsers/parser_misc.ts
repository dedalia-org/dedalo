/**
 * Runtime parsers — the single-fn families: iri / geo / info / map.
 * Oracles: diffusion/api/v1/lib/parsers/parser_iri.ts, parser_geo.ts,
 * parser_info.ts, parser_map.ts (behavior parity).
 */

import { hasDrawnFeatures } from '../../core/geo/drawn_features.ts';
import { decodeMarkupKeptEntities } from '../resolve/default_value.ts';
import {
	hasCoordinate,
	isStudioDefault,
	phpNumberFormat16RoundTrip,
	toCoordinate,
} from '../resolve/geo_coordinate.ts';
import { phpStripTags } from '../resolve/php_strip_tags.ts';
import { type FieldOutputCharge, fieldOutputCharges } from './field_output_charge.ts';
import { langViewsOf } from './lang_views.ts';
import { type RecordRow, recordRowsOf, sharedLeafRecord, sharedReadPath } from './record_rows.ts';
import type { ItemParserFn, ParserItem } from './types.ts';

// ---------------------------------------------------------------------------
// parser_iri::flat
// ---------------------------------------------------------------------------

/** Stored component_iri entry. */
interface IriValue {
	iri?: string | null;
	title?: string | null;
}

/**
 * Joins {iri,title} records into one flat string: "title, iri" per entry
 * (fields_separator between title and iri), entries joined by
 * records_separator. v6 emits one record PER entry even when empty, so two
 * empty iris diffuse as " | " — empties are included as "".
 *
 * ONE RESULT PER LANG. component_iri publishes one atom per stored lang (the
 * lg-nolan base and any per-language versions — default_value.ts); v6's
 * get_diffusion_value formats the ROW lang's slice only, falling back to the
 * base, so the versions must never be joined into the base's string. Each language is
 * formatted from what it shows of every linked record (lang_views.ts): a link
 * without a version in that language gives its base. Lang-neutral input (every
 * item lang null — the common case) is one view: the single result it always was.
 */
export const iriFlat: ItemParserFn = (items, options, ctx) => {
	if (!items || items.length === 0) return null;

	const fieldsSeparator = (options.fields_separator as string) ?? ', ';
	const recordsSeparator = (options.records_separator as string) ?? ' | ';

	const firstItem = items[0] as ParserItem;
	const results: ParserItem[] = [];
	for (const { lang, items: group } of langViewsOf(items, ctx.mainLang ?? null)) {
		const allFormattedEntries: string[] = [];
		for (const item of group) {
			const raw = item.value;
			if (raw === null || raw === undefined) continue;

			const entries: IriValue[] = Array.isArray(raw) ? (raw as IriValue[]) : [raw as IriValue];
			for (const entry of entries) {
				if (!entry || typeof entry !== 'object') continue;

				// NO trim: v6's component_iri::get_diffusion_value (:672-692) pushes
				// resolve_title()'s result and $value->iri VERBATIM, gating each only on
				// PHP empty(). A stored iri ending in a space is published with it
				// (bibliographic_references.ref_publications_url: ".../docs/2014-1 ").
				const iri = entry.iri ?? '';
				const title = entry.title ?? '';

				const formatted = title && iri ? `${title}${fieldsSeparator}${iri}` : iri || title;
				allFormattedEntries.push(formatted);
			}
		}
		if (allFormattedEntries.length === 0) continue;

		results.push({
			id: null,
			value: allFormattedEntries.join(recordsSeparator),
			tipo: firstItem.tipo,
			lang,
			section_id: firstItem.section_id,
			section_tipo: firstItem.section_tipo,
			...sharedLeafRecord(items),
			...sharedReadPath(items),
		});
	}

	return results.length === 0 ? null : results;
};

// ---------------------------------------------------------------------------
// parser_geo::geojson
// ---------------------------------------------------------------------------

/** Stored component_geolocation entry. */
interface GeoValue {
	id?: number;
	alt?: number;
	lat?: string | number;
	lon?: string | number;
	zoom?: number;
	lib_data?: GeoLayer[];
}

/** GeoJSON layer as stored in lib_data / emitted by this parser. */
interface GeoLayer {
	layer_id: number;
	text?: string;
	layer_data: object;
}

/**
 * Emits a GeoJSON layer array per item: lib_data with real features passes
 * through as-is; otherwise a Point FeatureCollection is built from lat/lon
 * (comma decimal separators normalized). No sentinel coordinate: absence is
 * structural (geo_coordinate.ts) — see the GEO LAW there.
 */
export const geoGeojson: ItemParserFn = (items) => {
	if (!items || items.length === 0) return null;

	const result: ParserItem[] = [];

	for (const item of items) {
		// Per-item layer scope (oracle DIFFTS-07 fix: no cross-item accumulation)
		const layerArray: GeoLayer[] = [];

		const raw = item.value;
		if (raw === null || raw === undefined) continue;

		const entries: GeoValue[] = Array.isArray(raw) ? (raw as GeoValue[]) : [raw as GeoValue];
		for (const geoObj of entries) {
			if (!geoObj || typeof geoObj !== 'object') continue;

			// lib_data only wins when it actually carries features
			if (hasDrawnFeatures(geoObj.lib_data)) {
				layerArray.push(...(geoObj.lib_data as GeoLayer[]));
			} else {
				const layer = buildGeojsonLayer(geoObj);
				if (layer) layerArray.push(layer);
			}
		}

		if (layerArray.length > 0) {
			result.push({ ...item, value: layerArray });
		}
	}

	return result.length > 0 ? result : null;
};

/**
 * lat/lon → single-Point FeatureCollection layer, or null when there is no
 * coordinate. Same predicate as ddo_fns.ts geojsonPointFallbackLayers: the
 * three geo publication paths must agree.
 *
 * The VIEW publishes. lat/lon is the map framing, and for many records it is the
 * only positional data there is, so publication has always read it and consumers
 * depend on that — it is not dropped when the item also carries drawn features.
 *
 * TWO refusals, and only two:
 *  · no coordinate (null/undefined/''), which is absence — 0 is NOT absence, it
 *    is the equator and the prime meridian. The old guard was falsy-based and
 *    silently dropped both.
 *  · the STUDIO DEFAULT, the factory map position the v6 client wrote on save
 *    whether or not anyone touched the map. It is fabricated wherever it
 *    appears, so it never reaches a consumer as a position.
 */
function buildGeojsonLayer(geoObj: GeoValue): GeoLayer | null {
	if (!hasCoordinate(geoObj.lat) || !hasCoordinate(geoObj.lon)) return null;

	const lat = toCoordinate(geoObj.lat);
	const lon = toCoordinate(geoObj.lon);

	if (isStudioDefault(lat, lon)) return null;

	return {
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
						// v6 widens both through number_format(…,16) + json_decode.
						coordinates: [phpNumberFormat16RoundTrip(lon), phpNumberFormat16RoundTrip(lat)], // GeoJSON order: [longitude, latitude]
					},
				},
			],
		},
	};
}

// ---------------------------------------------------------------------------
// parser_info::widget
// ---------------------------------------------------------------------------

/**
 * Filters component_info widget-dato entries ({widget, id|widget_id, value})
 * by parallel widget_name[i]/select[i] pairs and collects their values;
 * options.keys picks positional entries out of the collected list. Each value
 * keeps the links to the record it was read from (record_rows.ts).
 */
export const infoWidget: ItemParserFn = (items, options) => {
	if (!items || items.length === 0) return null;

	const widgetName = (options.widget_name as string[]) ?? [];
	const select = (options.select as string[]) ?? [];
	const keys = (options.keys as number[]) ?? null;

	const collected: Pick<ParserItem, 'value' | 'readPath'>[] = [];

	for (const item of items) {
		const dataArray: unknown[] = Array.isArray(item.value) ? item.value : [item.value];

		for (let i = 0; i < widgetName.length; i++) {
			const currentWidgetName = widgetName[i];
			const currentSelect = select[i] ?? null;

			// Widget outputs carry the selector under `widget_id` (legacy under `id`)
			const matched = dataArray.filter((el) => {
				const e = el as { widget?: string; id?: string; widget_id?: string } | null;
				return (
					e?.widget === currentWidgetName &&
					(e?.id === currentSelect || e?.widget_id === currentSelect)
				);
			});

			for (const el of matched) {
				collected.push({ ...sharedReadPath([item]), value: (el as { value?: unknown }).value });
			}
		}
	}

	if (collected.length === 0) return null;

	const finalValues = keys
		? keys.filter((i) => i < collected.length).map((i) => collected[i] ?? { value: undefined })
		: collected;

	const firstItem = items[0] as ParserItem;
	return finalValues.map((read) => ({ ...firstItem, ...read }));
};

// ---------------------------------------------------------------------------
// parser_info::default
// ---------------------------------------------------------------------------

/**
 * Cleans a component_info string value: strips <mark>/</mark> markers and,
 * when options.keys is set, keeps only the record_separator-split parts whose
 * index is listed (rejoined with the same separator). Empty results drop out.
 */
export const infoDefault: ItemParserFn = (items, options) => {
	if (!items || items.length === 0) return null;

	const keys = Array.isArray(options.keys) ? (options.keys as number[]) : null;
	const recordSeparator = (options.record_separator as string) ?? ', ';

	const result: ParserItem[] = [];

	for (const item of items) {
		const raw = item.value;
		if (raw === null || raw === undefined || raw === '') continue;

		let value = typeof raw === 'string' ? raw : String(raw);
		value = value.replace(/<\/?mark>/g, '');
		if (value === '') continue;

		if (keys !== null) {
			const beats = value.split(recordSeparator);
			const selection = beats.filter((_part, index) => keys.includes(index));
			value = selection.join(recordSeparator);
		}
		if (value === '') continue;

		result.push({ ...item, value });
	}

	return result.length > 0 ? result : null;
};

// ---------------------------------------------------------------------------
// parser_map::custom
// ---------------------------------------------------------------------------

/** `', '` — the join between a template field's index results. */
const JOIN_SEPARATOR_BYTES = 2;

/** `${id}` placeholders of a map template field. */
const PLACEHOLDER = /\$\{([a-zA-Z0-9_]+)\}/g;

/**
 * Handles read through ONE relation give one text per linked record: its several values of a handle
 * are joined with ' | ' (v6 get_valor), never rows of their own, which would leave the other handles
 * empty beside them (WC-2026-12-25-diffusion-map-pairs-by-record).
 */
function oneTextPerRecord(items: readonly ParserItem[]): ParserItem[] {
	const handlesOf = new Map<string, Set<string>>();
	const relationOf = ({ readPath }: ParserItem): string | undefined => readPath?.at(-1)?.relation;
	for (const item of items) {
		const relation = relationOf(item);
		if (relation === undefined) continue;
		handlesOf.set(relation, (handlesOf.get(relation) ?? new Set()).add(String(item.id)));
	}
	const joined = new Map<string, ParserItem>();
	return items.flatMap((item) => {
		const relation = relationOf(item);
		if (relation === undefined || (handlesOf.get(relation)?.size ?? 0) < 2) return [item];
		const key = JSON.stringify([String(item.id), item.readPath]);
		const first = joined.get(key);
		if (first === undefined) {
			const own = { ...item };
			joined.set(key, own);
			return [own];
		}
		first.value = [first.value, item.value].filter((text) => text !== '').join(' | ');
		return [];
	});
}

/**
 * Per-row interpolation of one template field (mapCustom step 2): one part per linked record its
 * placeholders were read from (record_rows.ts), the parts joined with ', '. Every part is charged
 * before it is kept (RCZ-179). A literal template (no placeholders, e.g. table:"publications") is
 * verbatim; all placeholders empty → null (v6).
 */
function interpolateTemplateField(
	tmplValue: string,
	{ section_id, section_tipo, texts }: MappedRecord,
	charge: FieldOutputCharge,
): string | null {
	const idsUsed = new Set([...tmplValue.matchAll(PLACEHOLDER)].map((m) => m[1] as string));
	if (idsUsed.size === 0) return tmplValue;
	// Built-in ids so templates can reference ${section_id}/${section_tipo}
	const builtIns = new Map([
		['section_id', section_id],
		['section_tipo', section_tipo],
	]);
	const read = texts.filter(({ id }) => idsUsed.has(String(id)) && !builtIns.has(String(id)));
	const rows: RecordRow<string>[] = recordRowsOf(oneTextPerRecord(read), ({ value }) => [
		String(value),
	]);
	const parts: string[] = [];
	let anyValue = false; // did ANY placeholder resolve non-empty?
	for (const [i, row] of rows.entries()) {
		const part = tmplValue.replace(PLACEHOLDER, (_match, idName: string) => {
			const v = builtIns.get(idName) ?? row.get(idName) ?? '';
			if (v !== '') anyValue = true;
			return v;
		});
		charge(part, Math.min(i, 1) * JOIN_SEPARATOR_BYTES); // before it is kept
		parts.push(part);
	}
	return anyValue ? parts.join(', ') : null;
}

/**
 * Builds a JSON array of objects from a map template (relation_list output):
 * items group by originating (section_id, section_tipo) record; each group
 * resolves the matching template row (literal section_tipo match, or the
 * '${section_tipo}'/absent wildcard) by interpolating ${id} placeholders.
 *
 * Repeated ids apply PER LINKED RECORD so "${b}, ${c}" pairs each author's
 * surname with their own name ("Gomez, Élian, Ugolini, Daniela"; record_rows.ts),
 * the rows joined by ", ". A field whose placeholders ALL resolve empty emits null (v6: a
 * publication with no author), and values are strip_tags(trim())-normalized
 * like v6 get_locator_value. Emits one item PER LANGUAGE (lang_views.ts: each
 * handle gives its value in that language, else its fallback) whose value is the
 * object array; one neutral item when no value carries a language (RDA-888).
 *
 * BOUNDED BY WEIGHT (RCZ-179): a value of the record the rows hang from is repeated in every
 * row (v6 parity, kept), so the output is rows × |value| — one edited record could make the
 * runner build gigabytes. Every part is charged, as it is built, against the field's output
 * ceiling (ctx.fieldOutputMaxBytes: its column's storage limit, per language: each is its own cell); past it the field is refused
 * `diffusion.value_rejected` — a field failure, so the record is HELD BACK (RCY-091), never
 * published cut.
 */
export const mapCustom: ItemParserFn = (items, options, ctx) => {
	if (!items || items.length === 0) return null;

	const mapTemplates = options.map as Record<string, unknown>[] | undefined;
	if (!mapTemplates || !Array.isArray(mapTemplates) || mapTemplates.length === 0) return null;

	const charges = fieldOutputCharges(
		'parser_map::custom',
		'a placeholder with one value is repeated once per value of another',
		ctx.fieldOutputMaxBytes,
	);
	const firstItem = items[0] as ParserItem;
	const result: ParserItem[] = [];
	for (const { lang, items: langItems } of langViewsOf(items, ctx.mainLang ?? null)) {
		const rows = mappedRowsOf(langItems, mapTemplates, charges(lang));
		if (rows.length === 0) continue;
		// One item per language whose value is the resolved object array (json output downstream)
		result.push({
			id: null,
			value: rows,
			tipo: firstItem.tipo,
			lang,
			section_id: null,
			section_tipo: null,
			...sharedLeafRecord(items),
			...sharedReadPath(items),
		});
	}
	return result.length > 0 ? result : null;
};

/** One linked record's handles and the texts each of them holds. */
interface MappedRecord {
	section_id: string;
	section_tipo: string;
	/** Its items, each value as plain text. */
	texts: ParserItem[];
}

/**
 * A placeholder's text. v6 resolves via get_locator_value → strip_tags(trim($value)). RCX-041: a
 * markup-safe text_area value completes its decode first (PHP decoded before strip_tags) — this
 * map's output is plain text.
 */
function mappedTextOf(item: ParserItem): string {
	if (item.value === null || item.value === undefined) return '';
	const raw = String(item.value);
	return phpStripTags(item.markupSafe === true ? decodeMarkupKeptEntities(raw) : raw).trim();
}

/** Items grouped by (section_id, section_tipo), each value as its plain text. */
function mappedRecordsOf(items: readonly ParserItem[]): MappedRecord[] {
	const groups = new Map<string, MappedRecord>();
	for (const item of items) {
		if (item.id === null || item.id === undefined) continue;
		const sectionId = String(item.section_id ?? '');
		const sectionTipo = String(item.section_tipo ?? '');
		const key = `${sectionId}__${sectionTipo}`;
		const group: MappedRecord = groups.get(key) ?? {
			section_id: sectionId,
			section_tipo: sectionTipo,
			texts: [],
		};
		groups.set(key, group);
		group.texts.push({ ...item, value: mappedTextOf(item) });
	}
	return [...groups.values()];
}

/** The template row for a section: its literal section_tipo, or the wildcard / absent one. */
function templateFor(
	templates: readonly Record<string, unknown>[],
	sectionTipo: string,
): Record<string, unknown> | undefined {
	return templates.find(({ section_tipo: wanted }) => {
		return !wanted || wanted === '${section_tipo}' || wanted === sectionTipo;
	});
}

/** One language's object rows: each linked record resolved against its template row. */
function mappedRowsOf(
	items: readonly ParserItem[],
	templates: readonly Record<string, unknown>[],
	charge: FieldOutputCharge,
): Record<string, string | null>[] {
	const rows: Record<string, string | null>[] = [];
	for (const record of mappedRecordsOf(items)) {
		const { section_id, section_tipo } = record;
		const template = templateFor(templates, section_tipo);
		if (template === undefined) continue;
		// v6 byte-order: section_tipo first, then section_id, then template fields
		const row: Record<string, string | null> = { section_tipo, section_id };
		for (const [key, value] of Object.entries(template)) {
			if (key === 'section_id' || key === 'section_tipo') continue; // already injected
			row[key] =
				typeof value === 'string' ? interpolateTemplateField(value, record, charge) : String(value);
		}
		rows.push(row);
	}
	return rows;
}

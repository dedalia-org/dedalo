/**
 * Runtime parsers — the single-fn families: iri / geo / info / map.
 * Oracles: diffusion/api/v1/lib/parsers/parser_iri.ts, parser_geo.ts,
 * parser_info.ts, parser_map.ts (behavior parity).
 */

import { DedaloError } from '../../core/errors/dedalo_error.ts';
import { decodeMarkupKeptEntities } from '../resolve/default_value.ts';
import {
	hasCoordinate,
	isStudioDefault,
	phpNumberFormat16RoundTrip,
	toCoordinate,
} from '../resolve/geo_coordinate.ts';
import { phpStripTags } from '../resolve/php_strip_tags.ts';
import { type ItemParserFn, MEDIUMTEXT_STORAGE_BYTES, type ParserItem } from './types.ts';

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
 * base, so the versions must never be joined into the base's string. Each lang
 * group is formatted on its own and keeps its lang; the projection ladder then
 * picks exact → nolan per row. Lang-neutral input (every item lang null — the
 * common case) is one group: the single result it always was.
 */
export const iriFlat: ItemParserFn = (items, options) => {
	if (!items || items.length === 0) return null;

	const fieldsSeparator = (options.fields_separator as string) ?? ', ';
	const recordsSeparator = (options.records_separator as string) ?? ' | ';

	// Group by lang in first-seen order ('lg-nolan' and null are the same base).
	const groups = new Map<string | null, ParserItem[]>();
	for (const item of items) {
		const key = !item.lang || item.lang === 'lg-nolan' ? null : item.lang;
		const group = groups.get(key);
		if (group === undefined) groups.set(key, [item]);
		else group.push(item);
	}

	const results: ParserItem[] = [];
	for (const group of groups.values()) {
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

		const firstItem = group[0] as ParserItem;
		results.push({
			id: null,
			value: allFormattedEntries.join(recordsSeparator),
			tipo: firstItem.tipo,
			lang: firstItem.lang,
			section_id: firstItem.section_id,
			section_tipo: firstItem.section_tipo,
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
			let hasFeatures = false;
			if (geoObj.lib_data && Array.isArray(geoObj.lib_data)) {
				for (const layer of geoObj.lib_data) {
					const ldata = layer.layer_data as { features?: unknown[] } | undefined;
					if (ldata?.features && Array.isArray(ldata.features) && ldata.features.length > 0) {
						hasFeatures = true;
						break;
					}
				}
			}

			if (hasFeatures) {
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
 * options.keys picks positional entries out of the collected list.
 */
export const infoWidget: ItemParserFn = (items, options) => {
	if (!items || items.length === 0) return null;

	const widgetName = (options.widget_name as string[]) ?? [];
	const select = (options.select as string[]) ?? [];
	const keys = (options.keys as number[]) ?? null;

	const collected: unknown[] = [];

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
				collected.push((el as { value?: unknown }).value);
			}
		}
	}

	if (collected.length === 0) return null;

	const finalValues = keys
		? keys.filter((i) => i < collected.length).map((i) => collected[i])
		: collected;

	const firstItem = items[0] as ParserItem;
	return finalValues.map((v) => ({ ...firstItem, value: v }));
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

/**
 * One field's running output tally (RCZ-179; no ceiling given = MEDIUMTEXT_STORAGE_BYTES): `charge(part, extra)` adds the part's UTF-8
 * bytes (+ `extra`) and refuses past `maxBytes` with `diffusion.value_rejected` — thrown
 * before the part is kept, so what the field holds never passes its ceiling by more than one
 * part (itself the size of its inputs).
 */
function fieldOutputCharge(
	maxBytes: number = MEDIUMTEXT_STORAGE_BYTES,
): (part: string, extra: number) => void {
	let used = 0;
	return (part, extra) => {
		used += Buffer.byteLength(part, 'utf8') + extra;
		if (used <= maxBytes) return;
		const message = `parser_map::custom: the mapped value would pass ${maxBytes} bytes, its target column's storage limit — a placeholder with one value is repeated once per value of another, so the record's data multiplies it; the record is held back until its data or the template changes`;
		throw new DedaloError('diffusion.value_rejected', {
			message,
			publicMessage: message,
			coordinates: { parser: 'parser_map::custom', limit: maxBytes },
		});
	};
}

/** One value of a handle, with the linked record it was read from (ParserItem.linkSlot). */
interface HandleValue {
	text: string;
	slot?: string | undefined;
	lang?: string | null;
}
type HandleValues = Map<string, HandleValue[]>;

/**
 * The records several handles of one template field share: the slots of the first hop that
 * feeds two of them, in the hop's order. Null = nothing to pair by record.
 */
function sharedSlots(idsUsed: readonly string[], idMap: HandleValues): string[] | null {
	const hopOf = (slot: string) => slot.slice(0, slot.lastIndexOf('#'));
	const ordinalOf = (slot: string) => Number(slot.slice(slot.lastIndexOf('#') + 1));
	const handlesOfHop = new Map<string, Set<string>>();
	const slotsOfHop = new Map<string, Set<string>>();
	for (const idName of new Set(idsUsed)) {
		for (const { slot } of idMap.get(idName) ?? []) {
			if (slot === undefined) continue;
			const hop = hopOf(slot);
			handlesOfHop.set(hop, (handlesOfHop.get(hop) ?? new Set()).add(idName));
			slotsOfHop.set(hop, (slotsOfHop.get(hop) ?? new Set()).add(slot));
		}
	}
	for (const [hop, handles] of handlesOfHop) {
		if (handles.size < 2) continue;
		return [...(slotsOfHop.get(hop) as Set<string>)].sort((a, b) => ordinalOf(a) - ordinalOf(b));
	}
	return null;
}

/**
 * One handle's text per linked record: the values of ONE language — the main one, else the
 * language-independent one, else the first stored — joined with ' | ' (v6 get_valor).
 */
function textBySlot(values: readonly HandleValue[], mainLang: string | null): Map<string, string> {
	const bySlot = new Map<string, Map<string, string[]>>();
	for (const { text, slot, lang } of values) {
		if (slot === undefined) continue;
		const langs = bySlot.get(slot) ?? new Map<string, string[]>();
		bySlot.set(slot, langs);
		const key = !lang || lang === 'lg-nolan' ? '' : lang;
		langs.set(key, [...(langs.get(key) ?? []), text]);
	}
	const chosen = (langs: Map<string, string[]>): string[] =>
		langs.get(mainLang ?? '') ?? langs.get('') ?? [...langs.values()][0] ?? [];
	return new Map(
		[...bySlot].map(([slot, langs]) => [
			slot,
			chosen(langs)
				.filter((text) => text !== '')
				.join(' | '),
		]),
	);
}

/** `${id}` placeholders of a map template field. */
const PLACEHOLDER = /\$\{([a-zA-Z0-9_]+)\}/g;

/**
 * Interpolation of one template field (mapCustom step 2). Handles read from the SAME linked
 * records pair by record: one of them empty stays empty, it never takes another record's value.
 * Otherwise per index: a placeholder with ONE value
 * is broadcast into every index (v6), a multi-valued one pairs by index; the index results join
 * with ', '. Every part is charged before it is kept (RCZ-179). A literal template (no
 * placeholders, e.g. table:"publications") is verbatim; all placeholders empty → null (v6).
 */
function interpolateTemplateField(
	tmplValue: string,
	idMap: HandleValues,
	charge: (part: string, extra: number) => void,
	mainLang: string | null,
): string | null {
	const idsUsed = [...tmplValue.matchAll(PLACEHOLDER)].map((m) => m[1] as string);
	if (idsUsed.length === 0) return tmplValue;
	const slots = sharedSlots(idsUsed, idMap);
	const slotTexts = new Map<string, Map<string, string>>();
	if (slots !== null) {
		for (const idName of idsUsed) {
			const texts = textBySlot(idMap.get(idName) ?? [], mainLang);
			if (slots.some((slot) => texts.has(slot))) slotTexts.set(idName, texts);
		}
	}
	const repeatCount =
		slots?.length ?? Math.max(1, ...idsUsed.map((idName) => idMap.get(idName)?.length ?? 0));
	const parts: string[] = [];
	let anyValue = false; // did ANY placeholder resolve non-empty?
	for (let i = 0; i < repeatCount; i++) {
		const part = tmplValue.replace(PLACEHOLDER, (_match, idName: string) => {
			const v = slotTexts.has(idName)
				? (slotTexts.get(idName)?.get(slots?.[i] ?? '') ?? '')
				: placeholderValueAt(idMap.get(idName), i);
			if (v !== '') anyValue = true;
			return v;
		});
		charge(part, Math.min(i, 1) * JOIN_SEPARATOR_BYTES); // before it is kept
		parts.push(part);
	}
	return anyValue ? parts.join(', ') : null;
}

/** A placeholder's value at index `i`: its only value broadcast, else the i-th (v6). */
function placeholderValueAt(values: readonly HandleValue[] | undefined, i: number): string {
	if (values === undefined || values.length === 0) return '';
	return (values.length === 1 ? values[0] : values[i])?.text ?? '';
}

/**
 * Builds a JSON array of objects from a map template (relation_list output):
 * items group by originating (section_id, section_tipo) record; each group
 * resolves the matching template row (literal section_tipo match, or the
 * '${section_tipo}'/absent wildcard) by interpolating ${id} placeholders.
 *
 * Handles of the same linked records pair BY RECORD (linkSlot); without that
 * provenance, repeated ids apply PER-INDEX so "${b}, ${c}" pairs the i-th surname with
 * the i-th name ("Gomez, Élian, Ugolini, Daniela"), index results joined by
 * ", ". A field whose placeholders ALL resolve empty emits null (v6: a
 * publication with no author), and values are strip_tags(trim())-normalized
 * like v6 get_locator_value. Emits ONE item whose value is the object array.
 *
 * BOUNDED BY WEIGHT (RCZ-179): a placeholder with ONE value is broadcast into every index (v6
 * parity, kept), so the output is repeatCount × |value| — one edited record could make the
 * runner build gigabytes. Every part is charged, as it is built, against the field's output
 * ceiling (ctx.fieldOutputMaxBytes: its column's storage limit); past it the field is refused
 * `diffusion.value_rejected` — a field failure, so the record is HELD BACK (RCY-091), never
 * published cut.
 */
export const mapCustom: ItemParserFn = (items, options, ctx) => {
	if (!items || items.length === 0) return null;

	const mapTemplates = options.map as Record<string, unknown>[] | undefined;
	if (!mapTemplates || !Array.isArray(mapTemplates) || mapTemplates.length === 0) return null;

	// 1. Group items by (section_id, section_tipo); collect id → value list
	const groups = new Map<
		string,
		{ section_id: string; section_tipo: string; idMap: HandleValues }
	>();

	for (const item of items) {
		if (item.id === null || item.id === undefined) continue;

		const sectionId = String(item.section_id ?? '');
		const sectionTipo = String(item.section_tipo ?? '');
		const key = `${sectionId}__${sectionTipo}`;

		if (!groups.has(key)) {
			groups.set(key, { section_id: sectionId, section_tipo: sectionTipo, idMap: new Map() });
		}
		const group = groups.get(key) as { idMap: HandleValues };
		const raw = item.value;
		// v6 resolves via get_locator_value → strip_tags(trim($value))
		// RCX-041: a markup-safe text_area value completes its decode first (PHP
		// decoded before strip_tags) — this map's output is plain text
		const text =
			raw !== null && raw !== undefined
				? item.markupSafe === true
					? decodeMarkupKeptEntities(String(raw))
					: String(raw)
				: null;
		const str = text !== null ? phpStripTags(text).trim() : '';
		const idKey = String(item.id);
		if (group.idMap.has(idKey)) {
			(group.idMap.get(idKey) as HandleValue[]).push({
				text: str,
				slot: item.linkSlot,
				lang: item.lang,
			});
		} else {
			group.idMap.set(idKey, [{ text: str, slot: item.linkSlot, lang: item.lang }]);
		}
	}

	if (groups.size === 0) return null;

	const charge = fieldOutputCharge(ctx.fieldOutputMaxBytes);

	// 3. Resolve each group against its template row
	const resolvedRows: Record<string, string | null>[] = [];

	for (const { section_id, section_tipo, idMap } of groups.values()) {
		// Built-in ids so templates can reference ${section_id}/${section_tipo}
		idMap.set('section_id', [{ text: section_id }]);
		idMap.set('section_tipo', [{ text: section_tipo }]);

		const template = mapTemplates.find((tmpl) => {
			const t = tmpl.section_tipo;
			if (!t || t === '${section_tipo}') return true; // wildcard or missing
			return t === section_tipo;
		});
		if (!template) continue;

		// v6 byte-order: section_tipo first, then section_id, then template fields
		const resolved: Record<string, string | null> = { section_tipo, section_id };

		for (const [key, tmplValue] of Object.entries(template)) {
			if (key === 'section_id' || key === 'section_tipo') continue; // already injected
			if (typeof tmplValue !== 'string') {
				resolved[key] = String(tmplValue);
				continue;
			}
			resolved[key] = interpolateTemplateField(tmplValue, idMap, charge, ctx.mainLang ?? null);
		}

		resolvedRows.push(resolved);
	}

	if (resolvedRows.length === 0) return null;

	// 4. One item whose value is the resolved object array (json output downstream)
	const firstItem = items[0] as ParserItem;
	return [
		{
			id: null,
			value: resolvedRows,
			tipo: firstItem.tipo,
			lang: firstItem.lang ?? null,
			section_id: null,
			section_tipo: null,
		},
	];
};

import { isJsonObject } from '../concepts/guards.ts';
/**
 * The ONTOLOGY DEFAULT map sources of a component_geolocation node —
 * `properties.map_sources` (WC-2026-11-06-geolocation-map-sources-legend).
 *
 * An installation (or a project's ontology) that wants every geolocation field
 * to offer the same base maps lists them on the component node:
 *
 *   "map_sources": [
 *     { "id": "ign_base", "label": "IGN base map", "type": "wms",
 *       "url": "https://…", "params": { … }, "attribution": "…" }
 *   ]
 *
 * It is a PROPERTIES key the engine reads — not an ontology node, and nothing
 * here creates one. Each entry is the stored-source shape (map_source.ts) with
 * two differences: the `id` is a short NAME (`^[a-z][a-z0-9_]{0,47}$`, unique in
 * the list) because there is no record counter to issue numbers from, and an
 * optional `label` for the picker (default: the id). The proxy request names a
 * default by `{section_tipo, component_tipo, default_id}` — a separate namespace
 * from stored ids by construction (a number against a name), so the two cannot
 * collide.
 *
 * DELIVERY. Each default says how the browser gets its tiles:
 *   `"delivery": "relay"` (the default when absent) — through the server's tile
 *     proxy, by name; the address never leaves the server.
 *   `"delivery": "direct"` — the BROWSER fetches the provider itself, for a
 *     provider whose terms forbid a relay (Esri's ArcGIS, the DARE atlas). Only
 *     an `xyz` https template; the picker entry then carries the template (the
 *     browser needs it), and the page's CSP `img-src` admits the template's exact
 *     host (geo/direct_tile_hosts.ts) — which is why only an ontology default,
 *     set by an administrator, may be direct: a source stored in a RECORD has no
 *     `delivery` key at all (the stored-source validator refuses unknown keys), so
 *     an editor's input can never widen the page policy. The core hard-codes no
 *     third-party provider; whether a provider's terms allow direct use is the
 *     administrator's decision, stated by adding the default.
 *
 * An entry that fails the validator is REJECTED, not dropped quietly: the result
 * lists every rejection with its index and reason, so the caller can log it, and
 * the proxy can tell "that default is broken" from "no such default". Rejected
 * entries are never offered and never fetched.
 *
 * `parseMapSourceDefaults` is pure; `readMapSourceDefaults` is the one accessor
 * that touches the ontology (the cached resolver, hub-coherent after an ontology
 * write).
 */

import { getPropertiesByTipo } from '../ontology/resolver.ts';
import { type Checked, checkPlainText, fail, pass } from './checked.ts';
import { isCspHost } from './direct_tile_hosts.ts';
import { type MapSourceBody, validateMapSource } from './map_source.ts';

export const MAP_SOURCE_DEFAULT_LIMITS = {
	maxDefaults: 32,
	maxLabel: 100,
} as const;

const DEFAULT_ID = /^[a-z][a-z0-9_]{0,47}$/;

/** How the browser gets a default's tiles (see the header). */
export const MAP_SOURCE_DELIVERIES = ['relay', 'direct'] as const;
export type MapSourceDelivery = (typeof MAP_SOURCE_DELIVERIES)[number];

export interface MapSourceDefault {
	/** The default's name — what `default_id` of a proxy request carries. */
	id: string;
	/** The picker text (the id when the node gives none). Plain text: the validator refuses `<` and `>`. */
	label: string;
	/** The validated source; carries no numeric id. */
	source: MapSourceBody;
	/** relay (through the tile proxy) or direct (the browser fetches the template). */
	delivery: MapSourceDelivery;
}

export interface RejectedMapSourceDefault {
	index: number;
	/** The entry's `id` when it was readable. */
	id?: string;
	reason: string;
}

export interface MapSourceDefaults {
	defaults: MapSourceDefault[];
	rejected: RejectedMapSourceDefault[];
}

/** A default's `id`: a short lowercase name (never a stored source's number). */
function checkDefaultId(raw: unknown, where: string): Checked<string> {
	return typeof raw === 'string' && DEFAULT_ID.test(raw)
		? pass(raw)
		: fail(`${where}.id: must be a name matching ${DEFAULT_ID.source}`);
}

/** The optional `delivery`: absent = relay. */
function checkDelivery(raw: unknown, where: string): Checked<MapSourceDelivery> {
	if (raw === undefined) return pass('relay');
	const match = MAP_SOURCE_DELIVERIES.find((option) => option === raw);
	return match === undefined
		? fail(`${where}.delivery: must be one of ${MAP_SOURCE_DELIVERIES.join(', ')}`)
		: pass(match);
}

/** The id, label and delivery of one entry, and the remainder to validate as a source. */
function splitDefault(
	raw: unknown,
	where: string,
): Checked<{
	id: string;
	label: string;
	delivery: MapSourceDelivery;
	rest: Record<string, unknown>;
}> {
	if (!isJsonObject(raw)) return fail(`${where}: must be an object`);
	const { id: rawId, label, delivery: rawDelivery, ...rest } = raw;
	const checkedId = checkDefaultId(rawId, where);
	if (!checkedId.ok) return checkedId;
	const id = checkedId.value;
	const delivery = checkDelivery(rawDelivery, where);
	if (!delivery.ok) return delivery;
	// The label goes into Leaflet's layer control, which writes HTML: plain text, like the attribution.
	const text = checkPlainText(
		label === undefined ? id : label,
		`${where}.label`,
		MAP_SOURCE_DEFAULT_LIMITS.maxLabel,
		false,
	);
	return text.ok ? pass({ id, label: text.value, delivery: delivery.value, rest }) : text;
}

/**
 * A direct default is fetched by the browser from its template: an `xyz` source (a WMS
 * GetMap is built server-side from params a browser would otherwise need in full) over
 * https (the page is https; its CSP admits the exact host only).
 */
/** The address a direct template is fetched from (its placeholders are path/query only — map_source_url.ts). */
function directUrlOf(url: string): URL {
	return new URL(url.replace(/\{[zxy]\}/g, '0'));
}

/** The host a direct template is fetched from (lower case: the URL parser folds it). */
function directHostOf(url: string): string {
	return directUrlOf(url).hostname;
}

/**
 * The ONE verdict on a direct default: what passes here is what the page draws
 * (the client checks the same literal `https://`) and what the CSP admits (the
 * same host grammar as geo/direct_tile_hosts.ts) — the three can never disagree.
 */
function directRefusal(source: MapSourceBody, where: string): string | null {
	if (source.type !== 'xyz') return `${where}.delivery: direct is only for an xyz source`;
	if (!source.url.startsWith('https://')) {
		return `${where}.delivery: a direct source must start with "https://" (lower case)`;
	}
	const address = directUrlOf(source.url);
	if (address.port !== '' || !isCspHost(address.hostname)) {
		return `${where}.delivery: a direct source needs a plain DNS host on the default port (the CSP admits the bare host)`;
	}
	return null;
}

function parseOne(raw: unknown, index: number): Checked<MapSourceDefault> {
	const where = `map_sources[${index}]`;
	const parts = splitDefault(raw, where);
	if (!parts.ok) return parts;
	const source = validateMapSource(parts.value.rest, where);
	if (!source.ok) return source;
	const { id, label, delivery } = parts.value;
	const refusal = delivery === 'direct' ? directRefusal(source.value, where) : null;
	if (refusal !== null) return fail(refusal);
	return pass({ id, label, source: source.value, delivery });
}

/** The `id` of a raw entry when it is a string (for a rejection's label). */
function rawIdOf(entry: unknown): string | undefined {
	return isJsonObject(entry) && typeof entry.id === 'string' ? entry.id : undefined;
}

/** Parse one entry and file it under `defaults` or `rejected` (a repeated name is rejected). */
function settleDefault(
	result: MapSourceDefaults,
	names: Set<string>,
	entry: unknown,
	index: number,
): void {
	const parsed = parseOne(entry, index);
	if (!parsed.ok) {
		result.rejected.push({ index, id: rawIdOf(entry), reason: parsed.reason });
	} else if (names.has(parsed.value.id)) {
		result.rejected.push({
			index,
			id: parsed.value.id,
			reason: `map_sources[${index}].id: appears twice`,
		});
	} else {
		names.add(parsed.value.id);
		result.defaults.push(parsed.value);
	}
}

function parseList(raw: readonly unknown[]): MapSourceDefaults {
	const result: MapSourceDefaults = { defaults: [], rejected: [] };
	const names = new Set<string>();
	for (const [index, entry] of raw.slice(0, MAP_SOURCE_DEFAULT_LIMITS.maxDefaults).entries()) {
		settleDefault(result, names, entry, index);
	}
	if (raw.length > MAP_SOURCE_DEFAULT_LIMITS.maxDefaults) {
		result.rejected.push({
			index: MAP_SOURCE_DEFAULT_LIMITS.maxDefaults,
			reason: `map_sources: more than ${MAP_SOURCE_DEFAULT_LIMITS.maxDefaults} entries`,
		});
	}
	return result;
}

/** `properties.map_sources` of a node's properties, parsed. Absent key = no defaults, no rejection. */
export function parseMapSourceDefaults(properties: unknown): MapSourceDefaults {
	const raw = isJsonObject(properties) ? properties.map_sources : undefined;
	if (raw === undefined || raw === null) return { defaults: [], rejected: [] };
	if (Array.isArray(raw)) return parseList(raw);
	return { defaults: [], rejected: [{ index: -1, reason: 'map_sources: must be an array' }] };
}

/** The defaults of one component node (the ontology's `properties.map_sources`). */
export async function readMapSourceDefaults(componentTipo: string): Promise<MapSourceDefaults> {
	return parseMapSourceDefaults(await getPropertiesByTipo(componentTipo));
}

/** The default named `defaultId`, or null. */
export function findMapSourceDefault(
	parsed: MapSourceDefaults,
	defaultId: unknown,
): MapSourceDefault | null {
	return parsed.defaults.find((entry) => entry.id === defaultId) ?? null;
}

/**
 * What the client picker is told about one default. Everything the page needs to DRAW the
 * layer and, for a RELAYED default, nothing it could use to reach the provider: the name it
 * asks the proxy for, the label, the type, the attribution the licence asks to be shown, and
 * the few numbers that decide which tiles are worth asking for (an xyz source's zoom bounds,
 * a wms source's CRS). The address, the layer names and every other parameter stay on the
 * server, where a provider key may live. Flat keys (no `params` object) on purpose: nothing
 * of a source's `params` is published as such. A DIRECT default carries its `url` template:
 * the browser fetches it, so the administrator who chose direct published it by that choice.
 */
export interface MapSourcePickerEntry {
	id: string;
	label: string;
	type: MapSourceBody['type'];
	delivery: MapSourceDelivery;
	/** direct only: the xyz template the browser fetches. */
	url?: string;
	/** Plain text (the validator refuses `<` and `>`): shown in the map's attribution control. */
	attribution: string;
	/** xyz: the source's own zoom bounds, when it states them. */
	min_zoom?: number;
	max_zoom?: number;
	/** wms: the CRS it declared — a geographic one is relayed from a minimum zoom only. */
	crs?: string;
}

/** The numbers a picker entry carries for `source`, by type. */
function pickerNumbers(source: MapSourceBody): Partial<MapSourcePickerEntry> {
	if (source.type === 'wms') return { crs: source.params.crs };
	const { min_zoom, max_zoom } = source.params;
	return {
		...(min_zoom === undefined ? {} : { min_zoom }),
		...(max_zoom === undefined ? {} : { max_zoom }),
	};
}

/** What the client picker may be told about the defaults: see `MapSourcePickerEntry` — a URL only for a direct one. */
export function mapSourcePickerEntries(
	defaults: readonly MapSourceDefault[],
): MapSourcePickerEntry[] {
	return defaults.map((entry) => ({
		id: entry.id,
		label: entry.label,
		type: entry.source.type,
		delivery: entry.delivery,
		...(entry.delivery === 'direct' ? { url: entry.source.url } : {}),
		attribution: entry.source.attribution,
		...pickerNumbers(entry.source),
	}));
}

/** The exact hosts of the DIRECT defaults (what the page's CSP `img-src` must admit for them). */
export function directDefaultHosts(defaults: readonly MapSourceDefault[]): string[] {
	const hosts = new Set<string>();
	for (const entry of defaults) {
		if (entry.delivery !== 'direct') continue;
		// The template's placeholders are path/query only (map_source_url.ts), so the host parses as is.
		hosts.add(directHostOf(entry.source.url));
	}
	return [...hosts];
}

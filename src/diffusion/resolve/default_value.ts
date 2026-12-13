/**
 * defaultPublicationValue — stored matrix data slice → typed ValueIR atoms
 * (DIFFUSION_SPEC §6, DIFFUSION_PLAN D3-P1 "component primitive").
 *
 * The TS successor of component_common::get_diffusion_data
 * (PHP class.component_common.php:3256-3368) for NON-relation models: typed
 * values straight from the stored slice, no formatting, no lang collapsing —
 * the transform/projection stages own all shaping. Relation-family models
 * never reach this module: the resolver walks their locators into chains.
 *
 * Per-model deviations ported from the PHP overrides:
 * - component_text_area (:2441-2453): html_entity_decode on every value;
 * - component_iri (:406-446): one atom PER STORED LANG whose value is that
 *   lang's {iri,title} entry array with lang stripped (parser_iri::flat
 *   consumes exactly that, per lang) — the projection ladder then applies
 *   the v6 chain row lang → base → main lang → any;
 * - component_geolocation (:336-358): per-point `id` stripped. THE VIEW
 *   PUBLISHES AS STORED and is never dropped — lat/lon/zoom are the map
 *   framing, for many records the only positional data there is, and consumers
 *   have read them since the first implementation. Features (lib_data) and the
 *   view are INDEPENDENT: neither replaces the other, and both go out together.
 *   Two refusals only (geo_coordinate.ts): an item with no coordinate and no
 *   drawn layer emits NO atom (PHP published the raw stored object), and the
 *   STUDIO DEFAULT — the client's factory map position — is withheld as the
 *   fabricated view it is, while any real features on that item still publish.
 *   (!) An earlier revision made drawn geometry WIN and dropped the view's
 *   lat/lon. That changed published bytes for existing records and was
 *   REVERTED. Do not reinstate it: test/unit/diffusion_geo_precedence.test.ts
 *   fails on the attempt;
 * - component_date / geolocation: typed 'date'/'geo' atoms (record_ir.ts);
 * - component_section_id: the record's own section_id scalar (pseudo-column).
 *
 * DESIGN NOTE (report-worthy): the per-model dispatch lives HERE as a switch
 * over the descriptor model — src/core/components/{types,registry}.ts stay
 * untouched. The optional `resolvePublicationValue` descriptor field the spec
 * sketches (§6) is not needed for P1: every model resolves from descriptor
 * metadata (column + model name) alone, so we prefer zero core edits.
 */

import { config } from '../../config/config.ts';
import {
	mapDataText,
	withholdRefusedTagAddresses,
} from '../../core/components/component_text_area/tag_html.ts';
import { getComponentModel, getFlatValueFamily } from '../../core/components/registry.ts';
import { mediaTypeOf } from '../../core/concepts/media.ts';
import type { MatrixRecord } from '../../core/db/matrix.ts';
import { DedaloError } from '../../core/errors/index.ts';
import { withoutUnpublishedGeoKeys } from '../../core/geo/geo_entry_keys.ts';
import { getColumnNameByModel } from '../../core/ontology/resolver.ts';
import { readComponentItems } from '../../core/resolve/component_data.ts';
import { phpTrim } from '../parsers/php_string.ts';
import type { MetaValueIR, ValueMeta } from '../parsers/types.ts';
import { hasCoordinate, isStudioDefault, toCoordinate } from './geo_coordinate.ts';
import { refuseSecretValuePublication } from './secret_value_refusal.ts';

/** A stored literal item ({id?, value, lang?} — component_data.ts contract). */
interface StoredItem {
	id?: unknown;
	value?: unknown;
	lang?: string | null;
	[extra: string]: unknown;
}

/** Where the value was read from — stamped as parser provenance. */
export interface ValueProvenance {
	/** ddo handle ('a','b',…) parser patterns reference — ResolveStep.ddoId. */
	sourceId?: string;
	/** Source component tipo (merge groups by it). */
	tipo: string;
	/** Set ONLY for values read from linked records (relation provenance) —
	 * the oracle datum carried section identity only on relation-derived
	 * groups, and merge/text_format grouping depends on that distinction. */
	sectionId?: number | string;
	sectionTipo?: string;
}

/** Build the meta bag off a provenance descriptor. */
export function metaFrom(provenance: ValueProvenance): ValueMeta {
	const meta: ValueMeta = { tipo: provenance.tipo };
	if (provenance.sourceId !== undefined) meta.sourceId = provenance.sourceId;
	if (provenance.sectionId !== undefined) meta.sectionId = provenance.sectionId;
	if (provenance.sectionTipo !== undefined) meta.sectionTipo = provenance.sectionTipo;
	return meta;
}

/** Stored lang → atom lang (null and 'lg-nolan' are both language-independent). */
function atomLangOf(lang: string | null | undefined): string | null {
	return !lang || lang === 'lg-nolan' ? null : lang;
}

/** Wrap a raw value as a scalar (primitives) or json (structures) atom. */
function rawToAtom(raw: unknown, lang: string | null, meta: ValueMeta): MetaValueIR {
	const atom: MetaValueIR =
		raw === null ||
		raw === undefined ||
		typeof raw === 'string' ||
		typeof raw === 'number' ||
		typeof raw === 'boolean'
			? { kind: 'scalar', value: raw ?? null, lang }
			: { kind: 'json', value: raw, lang };
	atom.meta = meta;
	return atom;
}

/**
 * Does the item carry hand-drawn geometry? A lib_data layer with at least one
 * feature. An empty lib_data (or layers with no feature) is editor state, not
 * geometry — same predicate as parser_misc.ts geoGeojson (`hasFeatures`).
 */
function hasDrawnGeometry(stored: Record<string, unknown>): boolean {
	const libData = stored.lib_data;
	if (!Array.isArray(libData)) return false;
	return libData.some((layer) => {
		const features = (layer as { layer_data?: { features?: unknown } } | null)?.layer_data
			?.features;
		return Array.isArray(features) && features.length > 0;
	});
}

/** A usable coordinate pair (0 included; ''/null/absent/unparseable are not). */
function hasPoint(stored: Record<string, unknown>): boolean {
	return hasCoordinate(stored.lat) && hasCoordinate(stored.lon);
}

/**
 * The characters a decode must never produce in published HTML: each one
 * turns text into markup or ends an attribute value (RCX-041).
 */
const MARKUP_SIGNIFICANT: ReadonlySet<string> = new Set(['&', '<', '>', '"', "'"]);

/** A numeric reference's character, or the reference as written when it names none. */
function decodeCodePoint(code: number, full: string): string {
	return Number.isNaN(code) || code > 0x10ffff ? full : String.fromCodePoint(code);
}

/**
 * The component_text_area override's html_entity_decode, MARKUP-SAFE — named
 * core entities + numeric (decimal/hex) references, like PHP's default
 * ENT_QUOTES|ENT_HTML401 table for the entities editor content actually uses,
 * EXCEPT the five markup-significant characters, which keep their entity.
 *
 * DELIBERATE DIVERGENCE from PHP (RCX-041, WC-2026-12-06-published-text-area-entities):
 * PHP decoded the WHOLE published value, so stored text `&lt;img onerror=…&gt;`
 * published as a live element, and a tag payload's escaped `&quot;` closed the
 * renderer's `data-data="…"` and opened an attacker-chosen attribute — script
 * on the public website, where Dédalo's CSP does not apply. The value is HTML
 * and is rendered as HTML, so an entity left encoded displays the same
 * character; only the markup it could have become is gone. `'` stays encoded
 * too: the save sanitizer keeps an attribute's original quoting, so a decoded
 * `&#39;` could end a single-quoted attribute.
 *
 * An out-of-range numeric reference (> U+10FFFF) stays as written (it threw a
 * RangeError and aborted the publication).
 */
export function decodeHtmlEntities(input: string): string {
	return mapDataText(input, decodeTextEntities);
}

/**
 * The decode of ONE data-state text run. ONLY text runs are decoded
 * (RCY-024 review, WC-2026-12-13-tag-marks-data-state-only addendum): inside an
 * UNQUOTED attribute value a decoded `&#x9;` / `&#10;` / `&#32;` ends the value
 * and the rest becomes an attribute of the editor's choosing (`alt=a&#x9;onerror=…`
 * passes the save sanitizer — the browser reads it as one value). Attribute
 * values, comments and raw-text bodies keep their bytes; the browser decodes
 * an attribute's references itself, so the published page reads the same.
 */
function decodeTextEntities(input: string): string {
	const named: Record<string, string> = {
		amp: '&',
		lt: '<',
		gt: '>',
		quot: '"',
		apos: "'",
		nbsp: ' ',
	};
	return input.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (full, entity: string) => {
		let decoded: string;
		if (entity.startsWith('#x') || entity.startsWith('#X')) {
			decoded = decodeCodePoint(Number.parseInt(entity.slice(2), 16), full);
		} else if (entity.startsWith('#')) {
			decoded = decodeCodePoint(Number.parseInt(entity.slice(1), 10), full);
		} else {
			decoded = named[entity] ?? full;
		}
		return MARKUP_SIGNIFICANT.has(decoded) ? full : decoded;
	});
}

/**
 * THE marker of a markup-safe value (RCY-248): every PRODUCER whose output went
 * through {@link decodeHtmlEntities} — the text_area branch below,
 * resolveComponentFnAtoms 'parse_tag_to_html' and
 * 'get_diffusion_v5_references_html' (both over ddo_fns parseTagValueToHtml) —
 * returns its atoms under this meta, so a plain-text sink (an rdf literal, a
 * mapCustom map) completes the decode for each of them. An unmarked
 * producer published the kept entities as text (`Tom &amp; Jerry`, then
 * serialised `&amp;amp;`). Census: published_text_area_entities_native
 * §producers.
 */
export function markupSafeMeta(meta: ValueMeta): ValueMeta {
	return { ...meta, markupSafe: true };
}

/**
 * The PLAIN-TEXT completion of {@link decodeHtmlEntities}: decodes exactly the
 * markup-significant entities it kept (`&amp; &lt; &gt; &quot; &#039;`, named
 * or numeric). Only for a sink whose output is plain text the serializer
 * escapes itself (an RDF literal, a strip_tags map) and only on a value marked
 * `meta.markupSafe` — the two passes together are PHP's html_entity_decode,
 * applied before the sink's strip_tags exactly as PHP did (RCX-041,
 * WC-2026-12-06-published-text-area-entities §plain-text sinks).
 */
export function decodeMarkupKeptEntities(input: string): string {
	const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
	return input.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (full, entity: string) => {
		let decoded: string;
		if (entity.startsWith('#x') || entity.startsWith('#X')) {
			decoded = decodeCodePoint(Number.parseInt(entity.slice(2), 16), full);
		} else if (entity.startsWith('#')) {
			decoded = decodeCodePoint(Number.parseInt(entity.slice(1), 10), full);
		} else {
			decoded = named[entity] ?? full;
		}
		return MARKUP_SIGNIFICANT.has(decoded) ? decoded : full;
	});
}

/**
 * The ddo `options` keys the MEDIA branch implements (PHP
 * component_media_common::get_diffusion_data :530-536 reads five). Anything
 * else is refused loudly rather than ignored — see mediaOptionsOf.
 */
const SUPPORTED_MEDIA_OPTIONS: ReadonlySet<string> = new Set(['quality', 'extension']);

/**
 * PHP truthiness, because that is the test the oracle applies to these keys:
 * every unimplemented media option is read as `$ddo->options->x ?? false` and
 * then used as a bool (component_media_common :530-536 → get_url). So
 * `"absolute": false` is BYTE-IDENTICAL to omitting the key, and refusing on
 * key PRESENCE would reject a ddo that merely spells out PHP's own defaults.
 */
function isPhpFalsy(value: unknown): boolean {
	if (value === undefined || value === null || value === false) return true;
	if (value === 0 || value === '' || value === '0') return true;
	return Array.isArray(value) && value.length === 0;
}

/**
 * Read a media ddo's tier selectors. `quality`/`extension` default to the
 * model's own defaults (PHP `$ddo->options->quality ?? $this->get_default_quality()`).
 *
 * Any OTHER key set to a TRUTHY value throws. PHP also honours `test_file`,
 * `absolute` and `default_add`, which this engine cannot reproduce faithfully:
 * `absolute` prefixes DEDALO_PROTOCOL.DEDALO_HOST, constants the TS engine
 * derives rather than configures, and `test_file`/`default_add` substitute a
 * placeholder or a fallback file after a filesystem stat, which this pure
 * primitive does not do. Ignoring them would publish the WRONG URL under a
 * config that asked for another one — precisely the silent narrowing the hard
 * rules ban — so an ontology that ASKS for one gets a named per-field error.
 *
 * An ontology that sets them FALSY is asking for the behaviour this engine
 * already has, and publishes normally: the refusal is about capability, not
 * about vocabulary.
 *
 * Ledger: engineering/wire_contract/WC-2026-08-09-diffusion-degradation-and-loud-ddo-fns.md
 */
function mediaOptionsOf(
	options: Record<string, unknown> | undefined,
	componentTipo: string,
	defaults: { quality: string; extension: string },
): { quality: string; extension: string } {
	if (options === undefined) return defaults;
	const unsupported = Object.keys(options).filter(
		(key) => !SUPPORTED_MEDIA_OPTIONS.has(key) && !isPhpFalsy(options[key]),
	);
	if (unsupported.length > 0) {
		throw new DedaloError('diffusion.unported_fn', {
			message:
				`media ddo '${componentTipo}': unsupported options ${unsupported.join(', ')} — this engine ` +
				`implements ${[...SUPPORTED_MEDIA_OPTIONS].join('/')} only (refusing to publish a URL the ontology did not ask for)`,
			coordinates: { tipo: componentTipo, options: unsupported.join(', ') },
		});
	}
	return {
		quality: typeof options.quality === 'string' ? options.quality : defaults.quality,
		extension: typeof options.extension === 'string' ? options.extension : defaults.extension,
	};
}

/**
 * The runtime ddo option the walker sets for an rdf get_data_number field
 * (FieldPlan.leafNumberTypes) — never read from the ontology.
 */
export const PHP_NUMBER_TYPES_OPTION = '__php_number_types';

/**
 * The PHP type json_decode gives each stored item's NUMBER token — 'double'
 * when the token carries '.', 'e' or 'E' (`1.0`, `2e3`), 'integer' otherwise —
 * aligned with readComponentItems (null/'' holes dropped the same way). JS
 * parses `1.0` and `1` to the same number, so the raw jsonb text (Postgres
 * keeps a numeric's scale) is re-read with JSON.parse source access. Null for
 * an item whose value is not a number.
 */
export function phpNumberTypesOf(
	record: MatrixRecord,
	model: string,
	componentTipo: string,
): ('integer' | 'double' | null)[] {
	const column = getColumnNameByModel(model);
	const text = column === null ? null : record.rawText[column as keyof MatrixRecord['rawText']];
	if (typeof text !== 'string') return [];
	type Reviver = (key: string, value: unknown, context?: { source?: string }) => unknown;
	const reviver: Reviver = (_key, value, context) =>
		typeof value === 'number' ? { __number_source: context?.source ?? String(value) } : value;
	const parsed = JSON.parse(text, reviver as (key: string, value: unknown) => unknown) as Record<
		string,
		unknown
	>;
	const slice = parsed[componentTipo];
	const list = Array.isArray(slice) ? slice : slice === undefined || slice === null ? [] : [slice];
	return list
		.filter((item) => item !== null && item !== '')
		.map((item) => {
			const raw =
				item !== null && typeof item === 'object' && 'value' in item
					? (item as { value: unknown }).value
					: item;
			const source = (raw as { __number_source?: unknown } | null)?.__number_source;
			if (typeof source !== 'string') return null;
			return /[.eE]/.test(source) ? 'double' : 'integer';
		});
}

/** The run's DIFF-C frontier verdict for a record a published value NAMES (frontierTargetAllowed). */
export type PublicTargetAllowed = (sectionTipo: string, sectionId: number) => Promise<boolean>;

/**
 * THE PUBLIC VALUE DOOR — defaultPublicationValue for a publication sink. A
 * component_text_area value leaves with every refused target's ADDRESS blanked
 * in its tag marks (owner 2026-12-13, "Yes, every public sink": svg glyph
 * locators, reference legacy inline data, person / note payloads — the mark kept,
 * its data emptied), the same decision the parse_tag_to_html render takes
 * (core withholdRefusedTagAddresses). Every other model is defaultPublicationValue
 * verbatim. The ONLY caller of defaultPublicationValue in src/ besides itself
 * (census: diffusion_reached_target_frontier "every public text sink").
 */
export async function publicPublicationValue(
	record: MatrixRecord,
	componentTipo: string,
	model: string,
	provenance: ValueProvenance,
	allowed: PublicTargetAllowed,
	ddoOptions?: Record<string, unknown>,
): Promise<MetaValueIR[]> {
	const atoms = defaultPublicationValue(record, componentTipo, model, provenance, ddoOptions);
	// The CANONICAL model: an alias stored in the ontology (component_html_text,
	// component_input_text_large) is a text_area too (review round 2 F2).
	const canonical = getComponentModel(model)?.alias ?? model;
	if (canonical !== 'component_text_area') return atoms;
	const gated: MetaValueIR[] = [];
	for (const atom of atoms) {
		// EVERY string of the value — a legacy / imported item that is not a string
		// (an object, an array) publishes its strings too (review round 2 F3).
		gated.push(
			'value' in atom
				? ({ ...atom, value: await withholdInStrings(atom.value, allowed) } as MetaValueIR)
				: atom,
		);
	}
	return gated;
}

/** `value` with every string in it (nested included) through withholdRefusedTagAddresses. */
async function withholdInStrings(value: unknown, allowed: PublicTargetAllowed): Promise<unknown> {
	if (typeof value === 'string') return withholdRefusedTagAddresses(value, allowed);
	if (Array.isArray(value)) {
		const out: unknown[] = [];
		for (const entry of value) out.push(await withholdInStrings(entry, allowed));
		return out;
	}
	if (value !== null && typeof value === 'object') {
		const out: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value))
			out[key] = await withholdInStrings(entry, allowed);
		return out;
	}
	return value;
}

/**
 * Resolve one NON-relation component's publication atoms from a loaded matrix
 * record. `model` must be the canonical (alias-resolved) descriptor model.
 * Empty slice → empty array (the oracle's "no data").
 *
 * `ddoOptions` is the ddo's verbatim `options` bag (ResolveStep.options): the
 * media branch reads the requested quality/extension tier from it.
 */
export function defaultPublicationValue(
	record: MatrixRecord,
	componentTipo: string,
	model: string,
	provenance: ValueProvenance,
	ddoOptions?: Record<string, unknown>,
): MetaValueIR[] {
	// component_info is DERIVED at read time (WC-2026-09-03): its stored `misc`
	// slot is never its value, so no caller may publish it. The resolver routes
	// the model to info_value.ts (the live compute) before reaching here.
	if (getFlatValueFamily(model) === 'info') {
		throw new DedaloError('internal.invariant', {
			message: `defaultPublicationValue: '${componentTipo}' (${model}) is derived — publish it through info_value.ts, never its stored slice`,
			coordinates: { tipo: componentTipo, model },
		});
	}
	// D3 (RCY-319): a secretValue model's stored slice is never a publication value.
	refuseSecretValuePublication(componentTipo, model);
	const meta = metaFrom(provenance);
	const mediaSpec = mediaTypeOf(model);
	// Validated BEFORE the empty-slice return: an option the engine does not
	// implement is a configuration fault of the ontology, and it must be
	// reported on the first record that carries the field, not only on the ones
	// that happen to hold media.
	const mediaTier =
		mediaSpec === null
			? null
			: mediaOptionsOf(ddoOptions, componentTipo, {
					quality: mediaSpec.defaultQuality,
					extension: mediaSpec.defaultExtension,
				});

	// component_section_id reads the structural column, not a JSONB slice.
	if (model === 'component_section_id') {
		return [rawToAtom(record.section_id, null, meta)];
	}

	const items = (readComponentItems(record, componentTipo, model) ?? []) as StoredItem[];
	if (items.length === 0) {
		// component_json publishes the STRING "null" when it holds nothing.
		// v6 component_json::get_diffusion_value (:184-208) does
		// json_handler::encode($value) on a null dato, which yields the four-character
		// "null", and its `!empty($value)` guard passes because that string is not
		// empty — so the column gets "null", not SQL NULL (template_map.data).
		// Scoped to this model on purpose: every other component publishes NULL when
		// empty, which is what the rest of the columns already match on.
		if (model === 'component_json') {
			return [rawToAtom('null', null, meta)];
		}
		return [];
	}

	// MEDIA models publish their FILE URL, not the stored dato object
	// (component_media_common::get_diffusion_data :453-580): external source
	// wins; else the REQUESTED quality + extension entry of the stored
	// files_info must exist (file_exist), and the value is its public URL
	// (get_url → DEDALO_MEDIA_URL + grammar path == the stored file_path).
	// No matching published file → NO value (the PHP null dd-object outcome).
	//
	// The tier comes from the ddo (`options.quality` / `options.extension`,
	// PHP :530-536) and falls back to the model defaults. Before this the
	// defaults were HARDCODED, so a publication field could only ever emit the
	// default tier however the ontology was configured.
	if (mediaTier !== null) {
		const tier = mediaTier;
		const first = items[0] as StoredItem & {
			external_source?: unknown;
			files_info?: {
				quality?: string;
				extension?: string;
				file_exist?: boolean;
				file_path?: string;
			}[];
		};
		if (typeof first.external_source === 'string' && first.external_source !== '') {
			return [rawToAtom(first.external_source, null, meta)];
		}
		const found = (first.files_info ?? []).find(
			(entry) =>
				entry.quality === tier.quality &&
				entry.extension === tier.extension &&
				entry.file_exist === true &&
				typeof entry.file_path === 'string' &&
				entry.file_path !== '',
		);
		if (found === undefined) return [];
		return [rawToAtom(`/dedalo/${config.mediaDir}${found.file_path}`, null, meta)];
	}

	switch (model) {
		case 'component_iri': {
			// ONE atom PER STORED LANG, each holding that lang's entry array with
			// the per-item lang stripped (the diffused IRI shape is {id,iri,title}).
			//
			// component_iri is TRANSLITERABLE (hasLangVersions: always): an
			// lg-nolan BASE plus optional per-language VERSIONS. v6
			// component_iri::get_diffusion_value (v6 class.component_iri.php
			// :652-665) publishes the ROW lang's slice and falls back to the
			// lg-nolan base when that slice is empty; its caller, the v6
			// diffusion_sql::build_data_field DEFAULT branch (v6
			// class.diffusion_sql.php:1803-1825), then falls back to the record's
			// MAIN lang and, last, to the first non-empty of every lang + lg-nolan.
			// So the full v6 chain is row lang → lg-nolan → main lang → any, and a
			// version-only record (no base) publishes that version in every row.
			// Splitting the atoms by lang hands that decision to the projection
			// ladder (project/lang_ladder.ts: exact → nolan → main → any) — the
			// same chain, rung for rung. The frozen v7 PHP
			// (get_diffusion_data :426-466, get_data() over every lang) merged all
			// slices into ONE lang-neutral object, so every row published the base
			// AND every version together — a regression, not the contract.
			//
			// A record holding only lg-nolan entries (the common case) yields the
			// same single lang-null atom as before: identical bytes.
			const byLang = new Map<string | null, Record<string, unknown>[]>();
			for (const item of items) {
				const { lang, ...clone } = item;
				const key = atomLangOf(lang as string | null | undefined);
				const group = byLang.get(key);
				if (group === undefined) byLang.set(key, [clone as Record<string, unknown>]);
				else group.push(clone as Record<string, unknown>);
			}
			return [...byLang].map(([lang, entries]) => rawToAtom(entries, lang, meta));
		}

		case 'component_geolocation': {
			// PHP strips the editor point id; atoms are typed 'geo'.
			// GEO LAW (geo_coordinate.ts): an item with no real coordinate and no
			// drawn layer is NOT a location — emit no atom. PHP published the
			// stored object raw, so a record the operator never placed on the map
			// still reached consumers (as the ex-sentinel Valencia point). 0 is a
			// coordinate; ''/null/absent is not.
			//
			// THE VIEW PUBLISHES, AND IS NOT DROPPED. lat/lon is the map framing,
			// and for many records it is the only positional data that exists —
			// publication has read it since the first implementation and consumers
			// depend on it, so the whole stored object goes out as before, drawn
			// features and framing together. An earlier revision dropped lat/lon
			// when the item carried geometry; that changed published bytes for
			// existing records and is exactly what must not happen here.
			//
			// The one refusal is the STUDIO DEFAULT: the factory map position the
			// v6 client wrote on save whether or not anyone touched the map. It is
			// fabricated wherever it appears and never reaches a consumer. An item
			// whose framing is the default but which carries real drawn features
			// still publishes those features — only the fabricated pair is withheld.
			const atoms: MetaValueIR[] = [];
			for (const item of items) {
				const raw = item.value ?? item;
				if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
				const stored = raw as Record<string, unknown>;
				// `sources` (upstream URLs, possibly with a provider token in the
				// template) and `legend` (embedded icons) are WITHHELD from
				// publication — the decision is data, geo/geo_entry_keys.ts, and this
				// is the one door that copies the stored entry whole
				// (WC-2026-11-06-geolocation-map-sources-legend). The other publication
				// paths read lat/lon/lib_data by name and never see them.
				const { id: _stripped, ...entry } = stored;
				const value = withoutUnpublishedGeoKeys(entry);
				const fabricated =
					hasPoint(stored) && isStudioDefault(toCoordinate(stored.lat), toCoordinate(stored.lon));
				if (fabricated) {
					if (!hasDrawnGeometry(stored)) continue;
					const { lat: _lat, lon: _lon, ...withoutFabricatedView } = value;
					atoms.push({
						kind: 'geo',
						value: withoutFabricatedView,
						lang: null,
						meta,
					} as MetaValueIR);
					continue;
				}
				if (!hasPoint(stored) && !hasDrawnGeometry(stored)) continue;
				atoms.push({ kind: 'geo', value, lang: null, meta } as MetaValueIR);
			}
			return atoms;
		}

		case 'component_date': {
			return items.map(
				(item) => ({ kind: 'date', value: item.value ?? item, lang: null, meta }) as MetaValueIR,
			);
		}

		case 'component_text_area': {
			// markupSafe: a plain-text sink completes the decode (ValueMeta.markupSafe)
			const textMeta = markupSafeMeta(meta);
			return items.map((item) => {
				const raw = item.value;
				const decoded = typeof raw === 'string' ? decodeHtmlEntities(raw) : (raw ?? null);
				return rawToAtom(decoded, atomLangOf(item.lang), textMeta);
			});
		}

		case 'component_input_text': {
			// v6 trims on the READ (component_input_text::get_valor :218-229) — but
			// only when this component IS the resolution target. Reached as another
			// ddo's label (portal `label`, or a component_select option) the value
			// never passes through get_valor and v6 publishes it verbatim; the
			// resolver marks that case with __via_label.
			const viaLabel = ddoOptions?.__via_label === true;
			return items.flatMap((item) => {
				const raw =
					item !== null && typeof item === 'object' && 'value' in item ? item.value : item;
				// EMPTY ENTRIES PUBLISH NOTHING. get_valor keeps a trimmed entry only
				// when it is non-empty (:226), so a component holding '' yields NULL —
				// publications.authors_name is NULL for the record whose rsc85 is [""].
				// The TERM path deliberately keeps that same slot (termRecordOf), which
				// is what puts the trailing ", " in publications.authors.
				if (typeof raw === 'string' && phpTrim(raw) === '') return [];
				const value = typeof raw === 'string' && !viaLabel ? phpTrim(raw) : (raw ?? null);
				return [rawToAtom(value, atomLangOf(item.lang), meta)];
			});
		}

		default: {
			// Base default (:3330-3364): one atom per stored entry, entry lang
			// preserved, value = entry.value ?? entry (media/info/json slices
			// store bare objects without a .value wrapper).
			const numberTypes =
				ddoOptions?.[PHP_NUMBER_TYPES_OPTION] === true
					? phpNumberTypesOf(record, model, componentTipo)
					: null;
			return items.map((item, position) => {
				const raw =
					item !== null && typeof item === 'object' && 'value' in item ? item.value : item;
				const phpNumberType = numberTypes?.[position] ?? null;
				const itemMeta = phpNumberType === null ? meta : { ...meta, phpNumberType };
				return rawToAtom(raw ?? null, atomLangOf(item.lang), itemMeta);
			});
		}
	}
}

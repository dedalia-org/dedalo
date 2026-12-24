/**
 * Import data engine (PHP component_common::conform_import_data +
 * unwrap_dedalo_data). Turns a CSV cell into a v7 component value.
 *
 * TWO PATHS, and the difference is the whole design:
 *
 *   - a cell that IS json holds items in the component's stored shape (a
 *     `dedalo_raw` export wraps them as {"dedalo_data": <slice>}, unwrapped
 *     first). It is conformed like typed input, NOT restored verbatim: a model's
 *     facet checks and normalizes it (text_area paragraphs are rewritten, a
 *     geolocation item is rebuilt without its id); a model with no facet takes
 *     the items as they are. The lossless door is the archive (core/archive).
 *   - a cell that is NOT json is HUMAN input ('12-03-1998', '1.234,56',
 *     '41.38, 2.17', '273,418'). Parsing it is model-specific: each model
 *     declares an `importConform` facet (tools/import_conform.ts) and that facet
 *     owns the cell.
 *
 * Without a facet a flat cell is REFUSED (a loud error on the row), never
 * written. This matters: a refused cell leaves the record's existing value
 * intact, whereas "conform to null and save" would CLEAR it — a silent
 * destruction of data the CSV never meant to touch. PHP is laxer here (it stores
 * the raw string and corrupts the column); we do not copy that.
 *
 * A DERIVED field refuses BOTH cell shapes (genericConform, the relation-column check).
 */

import {
	allComponentModels,
	getComponentModel,
	getImportConformId,
} from '../components/registry.ts';
import { isJsonObject } from '../concepts/guards.ts';
import type { ErrorCode } from '../errors/index.ts';
import type { ReportIssue } from '../errors/report_issue.ts';
import { savesInRequestLang } from '../ontology/resolver.ts';
import { chargeImport, type ImportCeiling, openImportCeiling } from './import_ceiling.ts';
import {
	IMPORT_CONFORM,
	type ImportConformContext,
	type JsonCell,
	severalLangsSentence,
} from './import_conform.ts';
import { cutText, REPORT_TEXT_MAX_CHARS } from './run_report.ts';

/**
 * PHP component_common::$components_using_value_property (bare scalar →
 * {value}). DERIVED from the descriptor facet `importValueProperty` (S2-26)
 * — a new model opts in by declaring the facet, never by editing this file.
 * CANONICAL names only (PHP's list is canonical; legacy aliases resolve to
 * their canonical model before import conforming). Membership is pinned by
 * test/unit/descriptor_completeness_tripwire.test.ts.
 */
export const VALUE_PROPERTY_MODELS: ReadonlySet<string> = new Set(
	allComponentModels()
		.filter((descriptor) => descriptor.importValueProperty === true)
		.map((descriptor) => descriptor.model),
);

/**
 * PHP json_handler::is_json (:190): TRUE only when the string DECODES to an array
 * or an object. Not a first-character sniff — '[Ac]' starts with '[' and is not
 * json, and PHP therefore treats it as literal text. (Our previous first-char
 * check called it a JSON decode failure and rejected the cell.) Bare scalars
 * ('5', 'true', 'null') are likewise NOT json here, which is why the string
 * branch ever sees a number at all.
 */
export function isJson(value: string): boolean {
	return decodeCell(value).isJson;
}

/** The answer for a cell that is not json (shared: it is never mutated). */
const NOT_JSON: JsonCell = Object.freeze({ isJson: false, decoded: null }) as JsonCell;

/**
 * Decode a cell ONCE: {isJson, decoded} — the shape every facet receives. ONE
 * JSON.parse per call (isJson's verdict and the value come from the same parse;
 * this used to parse twice), and the planner hands the result on through
 * {@link UnwrapResult.cell} so a cell is parsed once per plan pass, not four
 * times (RCY-018 follow-up: a 60 MB json cell cost ~1.6 GB per parse).
 */
export function decodeCell(value: string): JsonCell {
	const trimmed = value.trimStart();
	if (!trimmed.startsWith('[') && !trimmed.startsWith('{')) return NOT_JSON;
	try {
		const decoded: unknown = JSON.parse(value);
		return decoded !== null && typeof decoded === 'object' ? { isJson: true, decoded } : NOT_JSON;
	} catch (error) {
		// swallow:probe invalid JSON syntax answers NOT_JSON sentinel
		if (!(error instanceof SyntaxError)) throw error;
		return NOT_JSON;
	}
}

export interface UnwrapResult {
	/** The unwrapped inner dato re-encoded as a JSON string (or '' when empty). */
	value: string;
	/** Whether the {"dedalo_data":…} wrapper was recognized (its SOLE property). */
	wrapped: boolean;
	/** The dataframe array when the inner used the LEGACY {data, dataframe} envelope. */
	dataframe: unknown[] | null;
	/**
	 * False when the legacy envelope carried ONLY frames ({"dataframe":[…]} with
	 * no data key): the component's own data must then be left UNTOUCHED — only
	 * the frames are written. Distinct from an empty value, which CLEARS.
	 */
	hasData: boolean;
	/**
	 * `value` ALREADY DECODED (what decodeCell(value) answers), so the conform
	 * does not parse the cell again (ConformInput.cell). For a wrapped cell it is
	 * the inner value of the one parse, which is what decoding its re-encoding
	 * gives (JSON in, JSON out — `-0` alone reads back as `0`).
	 */
	cell: JsonCell;
}

/** The decoded form of an unwrapped inner value (an object or array is json; a scalar is not). */
function innerCell(inner: unknown): JsonCell {
	return inner !== null && typeof inner === 'object' ? { isJson: true, decoded: inner } : NOT_JSON;
}

/**
 * The READ-ONLY LEGACY inner envelope
 * (WC-2026-08-09-export-raw-dataframe-own-column): frames folded into their
 * main component's cell as {data|dato, dataframe}. Since 2026-08-09 the raw
 * export gives every dataframe slot its OWN column, so nothing we write ever
 * carries this again — but files exported before that, and v6/PHP-era files
 * (which spelled the key `dato`), must still import. Both spellings are
 * accepted; neither is ever emitted.
 *
 * Returns null when `inner` is not that envelope, so the caller passes it
 * through as an ordinary wrapped value.
 */
function splitLegacyFrameEnvelope(
	inner: unknown,
): { value: unknown; dataframe: unknown[] | null; hasData: boolean } | null {
	if (inner === null || typeof inner !== 'object' || Array.isArray(inner)) return null;
	const keys = Object.keys(inner);
	if (!keys.includes('dataframe')) return null;
	if (!keys.every((key) => key === 'data' || key === 'dato' || key === 'dataframe')) return null;

	const envelope = inner as { data?: unknown; dato?: unknown; dataframe?: unknown };
	const hasData = Object.hasOwn(envelope, 'data');
	return {
		value: (hasData ? envelope.data : envelope.dato) ?? null,
		dataframe: Array.isArray(envelope.dataframe) ? envelope.dataframe : null,
		hasData: hasData || Object.hasOwn(envelope, 'dato'),
	};
}

/**
 * Strip the dedalo_data wrapper (PHP unwrap_dedalo_data). Recognized only when
 * `dedalo_data` is the SOLE property — {"dedalo_data":1,"other":2} is a legit
 * component_json value and passes through unchanged. The legacy frame envelope
 * inside it, if any, is split out by splitLegacyFrameEnvelope.
 */
export function unwrapDedaloData(importValue: string): UnwrapResult {
	const cell = decodeCell(importValue);
	const result: UnwrapResult = {
		value: importValue,
		wrapped: false,
		dataframe: null,
		hasData: true,
		cell,
	};
	const decoded = cell.decoded;
	if (!cell.isJson || Array.isArray(decoded)) return result;
	const keys = Object.keys(decoded as object);
	if (keys.length !== 1 || keys[0] !== 'dedalo_data') return result;

	let inner = (decoded as { dedalo_data: unknown }).dedalo_data;
	const legacy = splitLegacyFrameEnvelope(inner);
	if (legacy !== null) {
		inner = legacy.value;
		result.dataframe = legacy.dataframe;
		result.hasData = legacy.hasData;
	}
	result.cell = innerCell(inner);
	if (inner === null) {
		result.value = '';
		result.wrapped = false;
	} else {
		// PHP JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES — JS JSON.stringify
		// already leaves unicode + slashes unescaped, matching byte-for-byte.
		result.value = JSON.stringify(inner);
		result.wrapped = true;
	}
	return result;
}

/**
 * The items to save, keyed by the lang they belong to.
 *
 * Three shapes arrive from conform, and only the first is obvious:
 *   - a lang-keyed OBJECT ({"lg-eng":[…], "lg-spa":[…]}) — a translatable export;
 *   - a FLAT array whose items each carry their own `lang` — the v7 stored shape
 *     (the raw export emits exactly this). Grouping it by item lang is what keeps
 *     every translation: a single set_data would force them all to the import lang;
 *   - a flat array with no langs — one group, at the component's own lang.
 *
 * Every executor that saves a conform result MUST group through here and save
 * one lang at a time (the save engine's set_data is lang-sliced, PHP
 * set_data_lang) — a flat merged save loses translations.
 */
export function groupItemsByLang(result: unknown, componentLang: string): Map<string, unknown[]> {
	const groups = new Map<string, unknown[]>();
	if (result === null || result === undefined) return groups;

	if (isJsonObject(result)) {
		for (const [lang, value] of Object.entries(result)) {
			if (!lang.startsWith('lg-')) continue;
			groups.set(lang, Array.isArray(value) ? value : [value]);
		}
		if (groups.size > 0) return groups;
	}

	const items = Array.isArray(result) ? result : [result];
	const hasItemLangs = items.some(
		(item) => isJsonObject(item) && typeof item.lang === 'string' && item.lang !== '',
	);
	if (!hasItemLangs) {
		groups.set(componentLang, items);
		return groups;
	}
	for (const item of items) {
		const lang =
			isJsonObject(item) && typeof item.lang === 'string' && item.lang !== ''
				? item.lang
				: componentLang;
		const group = groups.get(lang);
		if (group === undefined) groups.set(lang, [item]);
		else group.push(item);
	}
	return groups;
}

const BLANK_VALUES: ReadonlySet<unknown> = new Set([undefined, null, '']);

/** An item that says nothing: only its id and language, and a blank value. */
function isBlankItem(item: unknown): boolean {
	if (!isJsonObject(item)) return BLANK_VALUES.has(item);
	const { id: _id, lang: _lang, value, ...rest } = item;
	return Object.keys(rest).length === 0 && BLANK_VALUES.has(value);
}

/** What a language's items say, whatever their ids and language. */
function saidBy(items: readonly unknown[]): string {
	return JSON.stringify(
		items.map((item) => (isJsonObject(item) ? { ...item, id: undefined, lang: undefined } : item)),
	);
}

/**
 * The language groups a REPLACE of `target` saves, one save each — or why it cannot.
 *
 * Every save of a component that keeps no language (resolver.ts savesInRequestLang
 * false) lands in the ONE slice it has, so a save per group left the last language's
 * values and dropped the others, reported as an update (RDA-604). Such a component takes
 * one group: the filled one, or the first of several that say the same; different
 * values are refused. A RELATION stores a list of links, not a value per language:
 * its groups are one list. (An append collapses them the same way: appendLangGroups.)
 */
export async function replaceLangGroups(
	groups: Map<string, unknown[]>,
	target: { tipo: string; model: string },
): Promise<{ groups: Map<string, unknown[]> } | { failure: string }> {
	const entries = [...groups];
	const [first] = entries;
	if (first === undefined || entries.length === 1) return { groups };
	if (await savesInRequestLang(target.tipo, target.model)) return { groups };
	if (getComponentModel(target.model)?.column === 'relation') {
		return { groups: new Map([[first[0], entries.flatMap(([, items]) => items)]]) };
	}
	return onlyFilledGroup(entries, first);
}

/** The one group that says something, `first` when none does, or the refusal of several that differ. */
function onlyFilledGroup(
	entries: readonly [string, unknown[]][],
	first: [string, unknown[]],
): { groups: Map<string, unknown[]> } | { failure: string } {
	const filled = entries.filter(([, items]) => !items.every(isBlankItem));
	if (new Set(filled.map(([, items]) => saidBy(items))).size > 1) {
		return { failure: severalLangsSentence(filled.map(([lang]) => lang)) };
	}
	return { groups: new Map([filled[0] ?? first]) };
}

/** A failed/warning report object (the report's ImportRowIssue is built from it). */
export interface ConformFailure {
	section_id: number;
	data: unknown;
	component_tipo: string;
	msg: string;
	/**
	 * A TYPED refusal's registry code, its `label_key` (the label renders `msg` in
	 * the reader's language) + the label's details. Optional, additive on the wire
	 * (`failed[].code` / `failed[].label_key` / `failed[].details`); today only
	 * `section_id.out_of_record_range` (WC-2026-08-27-csv-ingest-refusals).
	 */
	code?: ErrorCode;
	label_key?: string;
	details?: Record<string, unknown>;
	/**
	 * The failure behind a FIXED `msg` (P2-23): the registered body + request id
	 * (src/core/errors/report_issue.ts) — the thrown value is in the server log,
	 * never in `msg`. Today: a record whose transaction rolled back.
	 */
	error?: ReportIssue;
}

export interface ConformResult {
	/** The conformed dato: array of v7 items | lang-keyed object | null (clear). */
	result: unknown;
	errors: ConformFailure[];
	/** Accepted, but flagged for a human. A SAMPLE (run_report.ts CappedLines): see `warningsOmitted`. */
	warnings: ConformFailure[];
	/** How many more warnings the value has than `warnings` lists; absent = it lists them all. */
	warningsOmitted?: number;
	msg: string;
	/**
	 * Frames the EXECUTOR must derive for items of `result` (T0-12: a
	 * component_iri label → its dd560 frame). Conform runs at plan/preview time,
	 * outside any transaction, so it never writes: it states the INTENT and the
	 * executor resolves + writes it inside the row's transaction
	 * (`import_iri_label.ts`). Absent = none. Never on the stored item.
	 */
	derivedFrames?: IriLabelIntent[];
}

/**
 * One label an imported component_iri item carries (T0-12). `item` is the
 * item's position in `result`: in the lang's array when `lang` names a key of a
 * lang-keyed result, else in the flat array (`lang` null).
 */
export interface IriLabelIntent {
	/** The fixed label slot of component_iri (dd560). */
	slot: 'dd560';
	lang: string | null;
	item: number;
	/** An existing dd1706 record id, or a label TEXT to find-or-create. */
	target: { section_id: number } | { label: string };
}

export interface ConformInput {
	model: string;
	importValue: string;
	columnName: string;
	/** The section being imported INTO (a relation resolves its targets against it). */
	sectionTipo: string;
	sectionId: number;
	componentTipo: string;
	/** The component's save lang ('lg-nolan' when not translatable). */
	lang?: string;
	/** True when the cell came out of a {"dedalo_data":…} wrapper. */
	wrapped?: boolean;
	/** The column map's decimal separator (component_number). */
	decimal?: string;
	/**
	 * The value is TEXT, not a cell: it is never JSON-decoded (MARC21 values —
	 * a '[1987]' stays the text '[1987]'). The facet's flat branch owns it.
	 */
	literal?: boolean;
	/**
	 * `importValue` already decoded by the caller (unwrapDedaloData's `cell`) —
	 * the cell is then not parsed again. Absent: decoded here.
	 */
	cell?: JsonCell;
	/**
	 * THE IMPORT CEILING a flat value's LIST pieces are charged to (RCZ-008 —
	 * import_ceiling.ts splitImportList): the CSV planner passes the file's.
	 * Absent: a ceiling of this ONE value, at the installation's bounds — a value
	 * can never split into more values than a whole import may hold.
	 */
	ceiling?: ImportCeiling;
	/** The refusal's label (the file's name); absent: the component tipo. */
	ceilingLabel?: string;
}

/**
 * A key that names no language, in a cell keyed by language ({"lg-eng":[…],"note":…}).
 * No executor saves it (groupItemsByLang reads the languages only), so the cell is
 * refused rather than imported without it. A component_json cell is one value: exempt.
 */
function strayLangKey(decoded: unknown): string | undefined {
	if (!isJsonObject(decoded)) return undefined;
	const keys = Object.keys(decoded);
	if (keys[0]?.startsWith('lg-') !== true) return undefined;
	return keys.find((key) => !key.startsWith('lg-'));
}

/** The decoded cell — a LITERAL value is text and is never JSON-decoded. */
function cellOf(input: ConformInput): JsonCell {
	if (input.literal === true) return NOT_JSON;
	return input.cell ?? decodeCell(input.importValue);
}

/**
 * The ceiling of ONE value conformed outside a file (Zotero, MARC21): the value
 * itself is its first unit — a split then charges only its extra pieces
 * (splitImportList), so the value is charged exactly its leaves, as in a file.
 */
function valueCeiling(componentTipo: string): ImportCeiling {
	const ceiling = openImportCeiling();
	chargeImport(ceiling, componentTipo, 0, 1);
	return ceiling;
}

/** What a facet reads beyond the cell (the defaults applied; a per-value ceiling when none is given). */
function facetContextOf(input: ConformInput): ImportConformContext {
	return {
		model: input.model,
		componentTipo: input.componentTipo,
		sectionTipo: input.sectionTipo,
		sectionId: input.sectionId,
		columnName: input.columnName,
		lang: input.lang ?? 'lg-nolan',
		wrapped: input.wrapped ?? false,
		decimal: input.decimal,
		literal: input.literal,
		ceiling: input.ceiling ?? valueCeiling(input.componentTipo),
		ceilingLabel: input.ceilingLabel ?? input.componentTipo,
	};
}

/**
 * Conform one CSV cell to a component dato.
 *
 * Order: the model's `importConform` facet owns the cell when it has one (it
 * handles BOTH its json and its flat forms — the model particularities live
 * there, not here). Otherwise: a json cell round-trips through the generic
 * normalizer, an empty cell clears, and a flat cell is REFUSED.
 */
export async function conformImportData(input: ConformInput): Promise<ConformResult> {
	const json = cellOf(input);
	const conformId = getImportConformId(input.model);
	const strayKey = conformId === 'json' ? undefined : strayLangKey(json.decoded);
	if (strayKey !== undefined) {
		return refusedCell(
			input,
			`IGNORED: malformed data, '${strayKey}' is not a language in a cell keyed by language`,
		);
	}
	return conformId === undefined
		? genericConform(input, json)
		: IMPORT_CONFORM[conformId](input.importValue, json, facetContextOf(input));
}

/**
 * {@link conformImportData} for a cell that REPLACES the component's data: also refused
 * when its languages do not fit the component ({@link replaceLangGroups}) — at plan time,
 * so the preflight lists it.
 */
export async function conformReplacement(input: ConformInput): Promise<ConformResult> {
	const conform = await conformImportData(input);
	if (conform.errors.length > 0) return conform;
	const groups = groupItemsByLang(conform.result, input.lang ?? 'lg-nolan');
	const lanes = await replaceLangGroups(groups, { tipo: input.componentTipo, model: input.model });
	return 'failure' in lanes ? refusedCell(input, lanes.failure) : conform;
}

/** A cell that is not written, with its reason. */
function refusedCell(input: ConformInput, msg: string): ConformResult {
	return {
		result: null,
		errors: [
			{
				section_id: input.sectionId,
				data: cutText(input.importValue),
				component_tipo: input.componentTipo,
				msg: cutText(msg, REPORT_TEXT_MAX_CHARS),
			},
		],
		warnings: [],
		msg: 'Error. Request failed',
	};
}

/** The path of a model with no facet: the json round-trip, an empty clear, a flat refusal. */
function genericConform(input: ConformInput, json: ReturnType<typeof cellOf>): ConformResult {
	const isValueProperty = VALUE_PROPERTY_MODELS.has(input.model);

	// A RELATION-column model with no facet is a DERIVED field (2026-08-05:
	// component_external, whose value lives in a third-party API — every other
	// relation model is required to declare a parser, and
	// descriptor_completeness_tripwire enforces that). It has no importable
	// form at all, so even the model-agnostic json round-trip is refused: the
	// local record has no slot the imported bytes belong in, and writing them
	// would put a fossil into a column the read path never consults again.
	if (getComponentModel(input.model)?.column === 'relation') {
		return refusedCell(
			input,
			`IGNORED: '${input.model}' is a DERIVED field — its value comes from an external service, so it can never be written from an import`,
		);
	}

	if (json.isJson) {
		const normalizeItems = (items: unknown[]): unknown[] =>
			items.map((v) =>
				(typeof v !== 'object' || v === null) && isValueProperty ? { value: v } : v,
			);
		let value: unknown = json.decoded;
		if (Array.isArray(value)) {
			value = normalizeItems(value);
		} else if (value !== null && typeof value === 'object') {
			const keys = Object.keys(value);
			const firstKey = keys[0];
			if (firstKey?.startsWith('lg-')) {
				const obj = value as Record<string, unknown>;
				for (const lang of keys) {
					const langValue = obj[lang];
					obj[lang] = normalizeItems(Array.isArray(langValue) ? langValue : [langValue]);
				}
			} else {
				const item = isValueProperty && !('value' in value) ? { value } : value;
				value = [item];
			}
		}
		return { result: value, errors: [], warnings: [], msg: 'OK' };
	}

	// '0' is a value, not an absence (PHP's one empty() exception).
	if (input.importValue === '') {
		return { result: null, errors: [], warnings: [], msg: 'OK' };
	}

	if (isValueProperty) {
		return {
			result: [{ value: input.importValue }],
			errors: [],
			warnings: [],
			msg: 'OK',
		};
	}

	// A flat cell for a model with no flat form. Writing it would either store a
	// raw string in a structured column (PHP's behavior — corruption) or flatten
	// to [] and CLEAR the record's existing value. Refuse, loudly and per-cell.
	return refusedCell(
		input,
		`IGNORED: '${input.model}' has no flat-value import form — the cell was NOT written, and the existing value was left untouched`,
	);
}

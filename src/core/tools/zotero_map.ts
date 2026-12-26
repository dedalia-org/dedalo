/**
 * The Zotero field map — the tool_import_zotero config (Tools configuration
 * dd996 over the register default dd1633, resolved by `getToolConfig`) and the
 * mapping of one CSL-JSON item (csl_json.ts) onto a section's components. PURE:
 * the server resolves every target's model kind first and passes it in
 * (`ZoteroMapContext.kindOf`); nothing here reads the database.
 *
 * The config (PHP tool_import_zotero register, dd1633):
 *
 *   map:   [{name: <CSL variable>, ddo_map: [{tipo, section_tipo}, …]}]
 *          — `id` names the CODE component a re-import matches on; an entry
 *          whose second ddo is a child of its first (`parent`) is a LINK: the
 *          text is the name of a record of the second ddo's section (found,
 *          else created) and the first ddo stores the locator (container-title →
 *          Series).
 *   main:  [{name, tipo} | {name: 'field_to_section_id', value}] — `section`,
 *          `pdf`, `identifying_image`, `field_standard_number`, and the CSL
 *          variable (default `call-number`) whose value is the record's
 *          ADDRESS (owner ruling 2026-11-17, superseding C18): the operator
 *          writes the section_id there, Zotero having no editable id. It names
 *          a Zotero FIELD — no component is bound to it. Only a canonical
 *          positive int4 is a record number (`recordNumberOf`); the door
 *          refuses the ITEM otherwise, and decides update / create-at-id.
 *   typology / standard_type: [{name, value: [locator…]}] — the CSL `type` and
 *          the ISBN/ISSN kind as list locators.
 *
 * Every value is emitted in the component's STORED JSON shape (`[{value}]`,
 * `[{iri}]`, `[{start, end?}]`, locator arrays), so the shared executor's
 * conform round-trips it (import_data.ts JSON branch) and never parses text.
 * WC-2026-11-12-zotero-csl-json-import.
 */

import { isJsonObject } from '../concepts/guards.ts';
import { INT4_MAX } from '../concepts/section_id.ts';
import { DedaloError } from '../errors/index.ts';
import {
	CSL_DATE_VARIABLES,
	CSL_NAME_VARIABLES,
	type CslItem,
	cslDate,
	cslDoiIri,
	cslNames,
	cslScalar,
	cslUnreadNameParts,
	cslZoteroIdentity,
} from './csl_json.ts';
import { type ImportCodeTarget, textAsParagraphs } from './import_code_lookup.ts';
import type { LinkField, MappedField } from './import_execute.ts';

/** Where an admin fixes the config — named by every config refusal. */
const CONFIG_HOME = 'the Tools configuration (dd996) / register default (dd1633)';

/** One `map` entry, validated. */
export interface ZoteroMapEntry {
	/** The CSL variable name ('title', 'author', 'container-title' …). */
	name: string;
	/** The component written (ddo_map[0].tipo). */
	tipo: string;
	/** Its section (ddo_map[0].section_tipo) — must be the imported section. */
	sectionTipo: string;
	/** A LINK entry's target: the named record's section + its name component. */
	link?: ImportCodeTarget;
}

/** The effective tool_import_zotero config. */
export interface ZoteroConfig {
	entries: ZoteroMapEntry[];
	/** The code component (the `id` entry) a re-import matches on. */
	idTarget?: ImportCodeTarget;
	typology: ReadonlyMap<string, unknown[]>;
	standardType: ReadonlyMap<string, unknown[]>;
	/** main.field_standard_number — the ISBN/ISSN kind (locators). */
	standardNumberTipo?: string;
	/**
	 * main.field_to_section_id — the CSL variable whose value is the record's
	 * ADDRESS (default `call-number`; owner ruling 2026-11-17). Absent = the
	 * Zotero key alone identifies a record.
	 */
	fieldToSectionId?: string;
	/** main.section — must be the imported section. */
	mainSectionTipo?: string;
	/** main.pdf — the component_pdf the `archive` attachment goes to. */
	pdfTipo?: string;
	/** main.identifying_image — the component_image the PDF cover goes to. */
	imageTipo?: string;
}

/**
 * How a target component stores a value — what the mapper emits for it:
 * `text` `[{value}]`, `html` `[{value:'<p>…</p>'}]`, `iri` `[{iri}]`, `date` /
 * `date_range` `[{start, end?}]` (the end kept only for a range), `relation`
 * locators, `other` (none of these: a date of mode period/time, a number …).
 */
export type TargetKind = 'text' | 'html' | 'iri' | 'date' | 'date_range' | 'relation' | 'other';

export interface ZoteroMapContext {
	kindOf: ReadonlyMap<string, TargetKind>;
}

/** One CSL item mapped. */
export interface ZoteroMappedRecord {
	/**
	 * The item's LIBRARY-SCOPED identity (T1-7 library, ruling 2026-11-27) —
	 * what the code component stores and is matched on: the canonical Zotero URI
	 * (`cslZoteroIdentity`), a bare key only for a library-less id; null without
	 * an `id`.
	 */
	code: string | null;
	/** The bare Zotero key — display only (report lines); null without an `id`. */
	key: string | null;
	/** Other spellings of `code` a stored code may hold (the as-written id). */
	spellings: string[];
	/** The legacy bare-key spelling (no library info), asked only when `code` finds none. */
	legacyKey: string | null;
	/**
	 * The `field_to_section_id` variable's value AS THE FILE CARRIES IT — a text
	 * trimmed, a number as its digits, anything else as its JSON — or null without
	 * one (absent, null, blank). NOT yet a record number: the door asks
	 * {@link recordNumberOf} and refuses the item whose value is not one.
	 */
	address: string | null;
	fields: MappedField[];
	links: LinkField[];
	/** The `archive` file name (a PDF staged in the same upload), or null. */
	archive: string | null;
	/** What this item lost on the way (a dropped range end, a season …). */
	notices: string[];
	/** CSL variables the map does not name — reported once per run. */
	unmapped: string[];
}

function configRefusal(where: string, why: string): DedaloError {
	const sentence = `Zotero config ${where} (${CONFIG_HOME}): ${why}`;
	return new DedaloError('request.invalid_options', { message: sentence, publicMessage: sentence });
}

/** One ddo row → `{tipo, section_tipo, parent?}`, or a refusal. */
function ddoOf(
	raw: unknown,
	where: string,
): { tipo: string; section_tipo: string; parent?: string } {
	if (!isJsonObject(raw) || typeof raw.tipo !== 'string' || typeof raw.section_tipo !== 'string') {
		throw configRefusal(where, `every ddo_map row needs 'tipo' and 'section_tipo'`);
	}
	return {
		tipo: raw.tipo,
		section_tipo: raw.section_tipo,
		...(typeof raw.parent === 'string' ? { parent: raw.parent } : {}),
	};
}

/** The entry's CSL name and its ddo rows, or a refusal naming the entry. */
function entryHead(raw: unknown, where: string): { name: string; ddoMap: unknown[] } {
	if (!isJsonObject(raw) || typeof raw.name !== 'string' || raw.name === '') {
		throw configRefusal(where, `an entry needs 'name' (the CSL variable)`);
	}
	if (!Array.isArray(raw.ddo_map) || raw.ddo_map.length === 0) {
		throw configRefusal(`${where} ('${raw.name}')`, `'ddo_map' must be a non-empty list`);
	}
	return { name: raw.name, ddoMap: raw.ddo_map };
}

/** A LINK's target: the second ddo, when it is a child of the first. */
function linkOf(
	first: { tipo: string },
	second: { tipo: string; section_tipo: string; parent?: string } | undefined,
): ImportCodeTarget | undefined {
	if (second === undefined || second.parent !== first.tipo) return undefined;
	return { sectionTipo: second.section_tipo, componentTipo: second.tipo };
}

/** One `map` entry → validated, or a refusal naming it. */
function parseMapEntry(raw: unknown, index: number): ZoteroMapEntry {
	const where = `map entry #${index}`;
	const { name, ddoMap } = entryHead(raw, where);
	const ddos = ddoMap.map((ddo) => ddoOf(ddo, `${where} ('${name}')`));
	const first = ddos[0] as { tipo: string; section_tipo: string };
	const link = linkOf(first, ddos[1]);
	return {
		name,
		tipo: first.tipo,
		sectionTipo: first.section_tipo,
		...(link === undefined ? {} : { link }),
	};
}

/** A `{name, value: [...]}` list entry. */
function isNamedList(entry: unknown): entry is { name: string; value: unknown[] } {
	return isJsonObject(entry) && typeof entry.name === 'string' && Array.isArray(entry.value);
}

/** `[{name, value:[…]}]` → name → value list. */
function parseNamedLists(raw: unknown, key: string): Map<string, unknown[]> {
	const lists = new Map<string, unknown[]>();
	if (raw === undefined) return lists;
	if (!Array.isArray(raw)) throw configRefusal(`'${key}'`, 'must be a list');
	for (const entry of raw) {
		if (!isNamedList(entry)) {
			throw configRefusal(`'${key}'`, `every entry must be {"name": …, "value": [locators]}`);
		}
		lists.set(entry.name, entry.value);
	}
	return lists;
}

/** One `main` entry's setting: its `tipo`, else its `value` (field_to_section_id); null for none. */
function mainEntrySetting(entry: unknown): { name: string; setting: string | null } {
	if (!isJsonObject(entry) || typeof entry.name !== 'string') {
		throw configRefusal(`'main'`, `every entry needs a 'name'`);
	}
	const setting = entry.tipo ?? entry.value;
	return { name: entry.name, setting: typeof setting === 'string' ? setting : null };
}

/** `main` → name → its `tipo` (or `value` for field_to_section_id). */
function parseMain(raw: unknown): Map<string, string> {
	const main = new Map<string, string>();
	if (raw === undefined) return main;
	if (!Array.isArray(raw)) throw configRefusal(`'main'`, 'must be a list');
	for (const entry of raw) {
		const { name, setting } = mainEntrySetting(entry);
		if (setting !== null) main.set(name, setting);
	}
	return main;
}

/** Copy `key` from `main` into `field` when set. */
function mainSetting<K extends keyof ZoteroConfig>(
	main: ReadonlyMap<string, string>,
	key: string,
	field: K,
): Partial<ZoteroConfig> {
	const value = main.get(key);
	return value === undefined ? {} : ({ [field]: value } as Partial<ZoteroConfig>);
}

/**
 * The Zotero config as the SERVER resolves it (`getToolConfig`, flat). REFUSES
 * (request.invalid_options, naming the entry and where the config lives) a
 * missing/empty `map`, a malformed entry or list, and a map without an `id`
 * entry: without a code component an import cannot recognise a record it
 * imported before, so every run would duplicate the library (PHP fataled on the
 * missing entry).
 */
export function readZoteroConfig(raw: Record<string, unknown>): ZoteroConfig {
	if (!Array.isArray(raw.map) || raw.map.length === 0) {
		throw configRefusal(
			`'map'`,
			'declares no CSL → component bindings for the Zotero import — author them there',
		);
	}
	const entries = raw.map.map(parseMapEntry);
	const id = entries.find((entry) => entry.name === 'id');
	if (id === undefined) {
		throw configRefusal(
			`'map'`,
			`no 'id' entry: the code component that stores the Zotero item key is what lets a re-import update the records it created instead of duplicating them`,
		);
	}
	const main = parseMain(raw.main);
	return {
		entries,
		idTarget: { sectionTipo: id.sectionTipo, componentTipo: id.tipo },
		typology: parseNamedLists(raw.typology, 'typology'),
		standardType: parseNamedLists(raw.standard_type, 'standard_type'),
		...mainSetting(main, 'field_standard_number', 'standardNumberTipo'),
		...addressVariableOf(main.get('field_to_section_id')),
		...mainSetting(main, 'section', 'mainSectionTipo'),
		...mainSetting(main, 'pdf', 'pdfTipo'),
		...mainSetting(main, 'identifying_image', 'imageTipo'),
	};
}

/**
 * `main.field_to_section_id`: the CSL variable that carries the record's
 * ADDRESS (none / blank = no such variable). REFUSES `id`: the Zotero key is an
 * identifier LOOKED UP in its code component (import_code_lookup.ts) and is
 * never a record number — naming it here would be the DATA-08 cast.
 */
function addressVariableOf(variable: string | undefined): Partial<ZoteroConfig> {
	if (variable === undefined || variable.trim() === '') return {};
	if (variable === 'id') {
		throw configRefusal(
			`'main' field_to_section_id`,
			`names 'id' — the Zotero key identifies a record by lookup and is never a record number; name the Zotero field the operator writes the section_id in (default 'call-number'), or remove the setting`,
		);
	}
	return { fieldToSectionId: variable };
}

/**
 * THE IMPORT LIMIT (owner ruling 2026-11-18): the largest section_id a matrix
 * row can hold (Postgres int4) IS the largest record number an import may name.
 * No lower bound is drawn: an address is taken as written up to it.
 */
export const RECORD_NUMBER_LIMIT = INT4_MAX;

/** A whole number as an address spells it: digits, no sign, no leading zero. */
const WHOLE_NUMBER = /^[1-9]\d*$/;

/**
 * THE ONE READING OF AN ADDRESS (owner ruling 2026-11-17, rule 1): `text` as a
 * record number, or null when it is not one. Canonical only — digits, no sign,
 * no leading zero, no fraction, no exponent, within int4 — so no cast ever
 * decides (`'12abc'` is not 12, `'007'` is not 7; PHP's `(int)` made both).
 */
export function recordNumberOf(text: string): number | null {
	if (!WHOLE_NUMBER.test(text)) return null;
	const number = Number(text);
	return number <= RECORD_NUMBER_LIMIT ? number : null;
}

/**
 * True when `text` IS a whole number in the address spelling but lies ABOVE
 * {@link RECORD_NUMBER_LIMIT} — the one non-address the door names apart from
 * the rest (owner ruling 2026-11-18): the operator wrote a record number, and
 * must be told it is past the limit, not that it "is not a number". Any length
 * of digits (a value past the float range is still above the limit).
 */
export function recordNumberAboveLimit(text: string): boolean {
	return WHOLE_NUMBER.test(text) && Number(text) > RECORD_NUMBER_LIMIT;
}

/**
 * Every config section must be the IMPORTED one (`sectionTipo`): an entry's
 * component, `main.section`. A link's TARGET section may differ — that is what
 * a link is. Refused BEFORE any file is read: PHP wrote an entry's component on
 * a record id of the imported section, i.e. an unrelated record of another one.
 */
export function assertConfigSection(cfg: ZoteroConfig, sectionTipo: string): void {
	const foreign = cfg.entries.filter((entry) => entry.sectionTipo !== sectionTipo);
	if (cfg.mainSectionTipo !== undefined && cfg.mainSectionTipo !== sectionTipo) {
		throw configRefusal(
			`'main' section`,
			`names section ${cfg.mainSectionTipo}, but this import writes into ${sectionTipo}`,
		);
	}
	if (foreign.length > 0) {
		const names = foreign.map((entry) => `'${entry.name}' (${entry.sectionTipo})`).join(', ');
		throw configRefusal(
			`'map'`,
			`${names} write a component of another section than ${sectionTipo}, the one this import writes into — fix the ddo_map`,
		);
	}
}

/** The record's mapped fields, accumulated per component in item order. */
class FieldSet {
	private readonly byTipo = new Map<string, MappedField>();
	readonly refused: MappedField[] = [];

	/** One more stored-shape JSON value for `tipo` (several accumulate: ISBN + ISSN). */
	add(tipo: string, items: unknown[]): void {
		const json = JSON.stringify(items);
		const field = this.byTipo.get(tipo);
		if (field === undefined) this.byTipo.set(tipo, { component_tipo: tipo, values: [json] });
		else field.values.push(json);
	}

	refuse(tipo: string, raw: unknown, why: string): void {
		this.refused.push({ component_tipo: tipo, values: [JSON.stringify(raw)], refusal: why });
	}

	all(): MappedField[] {
		return [...this.byTipo.values(), ...this.refused];
	}
}

/** What the per-variable handlers share for one item. */
interface ItemScope {
	cfg: ZoteroConfig;
	ctx: ZoteroMapContext;
	fields: FieldSet;
	record: ZoteroMappedRecord;
}

/** Texts in the target's stored shape, or the refusal when the target holds no text. */
function textItems(kind: TargetKind | undefined, texts: readonly string[]): unknown[] | string {
	if (kind === 'iri') return texts.map((iri) => ({ iri }));
	if (kind === 'html') return texts.map((text) => ({ value: textAsParagraphs(text) }));
	if (kind === 'text') return texts.map((value) => ({ value }));
	return `a text value cannot be stored in this component (${kind ?? 'unknown model'})`;
}

/** Write `texts` into `tipo` in its stored shape, or refuse the field. */
function addTexts(scope: ItemScope, tipo: string, texts: readonly string[], raw: unknown): void {
	const items = textItems(scope.ctx.kindOf.get(tipo), texts);
	if (typeof items === 'string') scope.fields.refuse(tipo, raw, items);
	else scope.fields.add(tipo, items);
}

/** Locators into a relation component, or refuse the field. */
function addLocators(scope: ItemScope, tipo: string, locators: unknown[], raw: unknown): void {
	if (scope.ctx.kindOf.get(tipo) !== 'relation') {
		scope.fields.refuse(tipo, raw, 'a list value needs a relation component');
		return;
	}
	scope.fields.add(tipo, locators);
}

/** `id` → the library-scoped identity into the code component, and the record's match keys. */
function mapId(scope: ItemScope, entry: ZoteroMapEntry, value: unknown): void {
	const id = cslScalar(value);
	if (id === null || id.trim() === '') {
		scope.fields.refuse(entry.tipo, value, 'the item id is not a text');
		return;
	}
	const identity = cslZoteroIdentity(id);
	scope.record.code = identity.code;
	scope.record.key = identity.key;
	scope.record.spellings = identity.spellings;
	scope.record.legacyKey = identity.legacyKey;
	addTexts(scope, entry.tipo, [identity.code], value);
}

/** `type` → the configured typology locators (v6: the locators, never their text). */
function mapType(scope: ItemScope, entry: ZoteroMapEntry, value: unknown): void {
	const locators = scope.cfg.typology.get(String(value));
	if (locators === undefined) {
		scope.fields.refuse(
			entry.tipo,
			value,
			`the CSL type '${String(value)}' has no entry in the config 'typology'`,
		);
		return;
	}
	addLocators(scope, entry.tipo, locators, value);
}

/** ISBN / ISSN → the number, and the number's kind into main.field_standard_number. */
function mapStandardNumber(scope: ItemScope, entry: ZoteroMapEntry, value: unknown): void {
	mapScalar(scope, entry, value);
	const tipo = scope.cfg.standardNumberTipo;
	if (tipo === undefined) {
		scope.record.notices.push(
			`${entry.name}: the number kind was not recorded — the config 'main' names no field_standard_number`,
		);
		return;
	}
	const locators = scope.cfg.standardType.get(entry.name);
	if (locators === undefined) {
		scope.fields.refuse(
			tipo,
			entry.name,
			`the config 'standard_type' has no entry '${entry.name}'`,
		);
		return;
	}
	addLocators(scope, tipo, locators, entry.name);
}

/** A link entry → the named record's link (resolved by the executor, inside the record tx). */
function mapLink(scope: ItemScope, entry: ZoteroMapEntry, value: unknown): void {
	const text = cslScalar(value);
	if (entry.link === undefined || text === null) {
		scope.fields.refuse(entry.tipo, value, 'a link value must be the linked record name (a text)');
		return;
	}
	if (text.trim() === '') return;
	scope.record.links.push({ component_tipo: entry.tipo, target: entry.link, text: text.trim() });
}

/** A CSL name variable → one item per name. */
function mapNames(scope: ItemScope, entry: ZoteroMapEntry, value: unknown): void {
	const names = cslNames(value);
	if ('refusal' in names) {
		scope.fields.refuse(entry.tipo, value, names.refusal);
		return;
	}
	for (const part of cslUnreadNameParts(value)) {
		scope.record.notices.push(`${entry.name}: the name part '${part}' was not imported`);
	}
	if (names.length > 0) addTexts(scope, entry.tipo, names, value);
}

/** A CSL date variable → the date component's stored item. */
function mapDate(scope: ItemScope, entry: ZoteroMapEntry, value: unknown): void {
	const kind = scope.ctx.kindOf.get(entry.tipo);
	if (kind !== 'date' && kind !== 'date_range') {
		scope.fields.refuse(
			entry.tipo,
			value,
			'a CSL date needs a component_date of mode date or range',
		);
		return;
	}
	const date = cslDate(value, kind === 'date_range');
	if ('refusal' in date) {
		scope.fields.refuse(entry.tipo, value, date.refusal);
		return;
	}
	scope.record.notices.push(...date.notices.map((notice) => `${entry.name}: ${notice}`));
	scope.fields.add(entry.tipo, [date.item]);
}

/** Any other variable: a scalar text (DOI as its IRI). */
function mapScalar(scope: ItemScope, entry: ZoteroMapEntry, value: unknown): void {
	const text = cslScalar(value);
	if (text === null) {
		scope.fields.refuse(entry.tipo, value, `'${entry.name}' is not a text value`);
		return;
	}
	if (text.trim() === '') return;
	addTexts(scope, entry.tipo, [entry.name === 'DOI' ? cslDoiIri(text) : text], value);
}

/** How one mapped variable is written. */
type VariableHandler = (scope: ItemScope, entry: ZoteroMapEntry, value: unknown) => void;

/** The variables with a ROLE of their own (PHP's switch cases). */
const ROLE_HANDLERS: ReadonlyMap<string, VariableHandler> = new Map([
	['id', mapId],
	['type', mapType],
	['ISBN', mapStandardNumber],
	['ISSN', mapStandardNumber],
]);

/** One mapped variable's handler: by its role, then link, then its CSL kind. */
function handlerFor(entry: ZoteroMapEntry): VariableHandler {
	const role = ROLE_HANDLERS.get(entry.name);
	if (role !== undefined) return role;
	if (entry.link !== undefined) return mapLink;
	if (CSL_NAME_VARIABLES.has(entry.name)) return mapNames;
	return CSL_DATE_VARIABLES.has(entry.name) ? mapDate : mapScalar;
}

/**
 * The `field_to_section_id` variable's value as the door will judge it (see
 * `ZoteroMappedRecord.address`): a scalar as its trimmed text, null / blank as
 * NO address, anything else as its JSON — so the door's refusal can NAME what
 * the file carried instead of a silent skip.
 */
function addressText(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	const text = (cslScalar(value) ?? JSON.stringify(value)).trim();
	return text === '' ? null : text;
}

/**
 * Carry the record's ADDRESS (owner ruling 2026-11-17): true when `name` is the
 * configured `field_to_section_id` variable. Never written by this step — the
 * variable names a Zotero field, not a component; a map entry of the same name
 * (an install's choice) is written by its ordinary handler, as text.
 */
function carryAddress(scope: ItemScope, name: string, value: unknown): boolean {
	if (name !== scope.cfg.fieldToSectionId) return false;
	scope.record.address = addressText(value);
	return true;
}

/** One CSL variable of the item: the address, the attachment, a mapped field — or unmapped. */
function mapVariable(
	scope: ItemScope,
	byName: ReadonlyMap<string, ZoteroMapEntry>,
	name: string,
	value: unknown,
): void {
	const isAddress = carryAddress(scope, name, value);
	const entry = byName.get(name);
	if (entry === undefined) {
		if (!isAddress) scope.record.unmapped.push(name);
	} else if (name === 'archive') mapArchive(scope, value);
	else handlerFor(entry)(scope, entry, value);
}

/** `archive` is the PDF attachment, imported after the record commits — never a field. */
function mapArchive(scope: ItemScope, value: unknown): void {
	const file = cslScalar(value);
	if (file !== null && file.trim() !== '') scope.record.archive = file.trim();
}

/** Map one CSL item onto the configured components (variables in item order). */
export function mapCslItem(
	item: CslItem,
	cfg: ZoteroConfig,
	ctx: ZoteroMapContext,
): ZoteroMappedRecord {
	const record: ZoteroMappedRecord = {
		code: null,
		key: null,
		spellings: [],
		legacyKey: null,
		address: null,
		fields: [],
		links: [],
		archive: null,
		notices: [],
		unmapped: [],
	};
	const scope: ItemScope = { cfg, ctx, fields: new FieldSet(), record };
	const byName = new Map(cfg.entries.map((entry) => [entry.name, entry]));
	for (const [name, value] of Object.entries(item)) mapVariable(scope, byName, name, value);
	record.fields = scope.fields.all();
	return record;
}

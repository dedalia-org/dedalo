/**
 * TAGS_INFO — the RESOLVED tag payload of one transcription (PHP
 * dd_component_text_area_api::get_tags_info, which delegated to
 * component_text_area::get_tags_data_as_terms / get_annotations /
 * get_tags_persons).
 *
 * A transcription's text carries only tag MARKS — `[index-n-58-…]`,
 * `[note-a-3-data:{'section_tipo':'rsc326',…}:data]`. What each mark MEANS
 * (which thesaurus term the index points at, what the note says) lives in
 * other records, so any consumer that must display tags asks this feed once
 * and resolves every mark locally instead of one request per mark. Its only
 * caller today is `tool_tr_print` (the print/read layout).
 *
 * WHERE each type comes from is declared in the text_area's ontology
 * `properties` — a missing property means "this install does not use that tag
 * type", and the key is simply ABSENT from the result (PHP `isset` gating):
 *
 *   tags_index     {tipo:'rsc860', …}  the portal holding the index locators
 *   tags_reference {tipo:'rsc1368', …} same shape, reference tags
 *   tags_notes     {<section_tipo>:[{id,type,component_tipo}]} note ddo_map
 *   tags_persons   see tags_persons.ts (shared with the EDIT emit feed)
 *
 * Wire law (WC-2026-08-10-section-id-int-canonical, repealing the STRING half
 * of WC-077/WC-065 for record addresses): every `section_id` in the PAYLOAD is
 * emitted in canonical form — a stored numeric string becomes an int, while an
 * external remote id ('001338683', 'Q42') survives verbatim.
 *
 * `tag_id` STAYS A STRING and is NOT part of that repeal: tool_tr_print matches
 * it with strict `===` against a group captured out of the text by regex
 * (render_tool_tr_print.js `el.data.tag_id === tag_id`), so it is a text token,
 * not a record address. The note lookup on the same page already compares
 * addresses with `parseInt()` on both sides, so int ids match there.
 *
 * READ DOOR (WC-2026-11-10-tags-info-read-door). The HOST door (section >= 1,
 * the text_area's pair grant, the record scope) is the API handler's; every
 * HOP this feed takes into OTHER data is gated here, with the principal THREADED
 * IN as a parameter (never ambient), through the read door's own helpers
 * (security/read_door.ts doorComponentAllowed — the loud refusal recorder):
 *   - a NOTE record: each `tags_notes` ddo's (note section, component) pair
 *     grant + the note record's scope. A refused note is DROPPED and its id
 *     named in `withheld_notes` (owner OD-2 (a));
 *   - index / reference: the HOST tag-source component (`tags_<type>.tipo`)
 *     needs its own pair grant on the host section; refused → the type's key
 *     is absent and the refusal recorded. Term LABELS pass "as displayed"
 *     (owner OD-3 (a), the D4 export precedent) — no per-term section grant;
 *   - persons: the inverse related search runs SCOPED to the principal and
 *     BOUNDED (RCY-130, WC-2026-12-13-related-feed-bounded): at most
 *     RELATED_FEED_CEILING referencing records, a cut feed owes one
 *     `search.page_clamped` notice — never `limit:false`.
 * Notes are resolved once per note RECORD (N marks of one note = one read, one
 * entry) and weighed on the request work budget BEFORE the first read.
 * `principal` undefined = an INTERNAL read (the read door's convention): no gate.
 *
 * (!) The IN-TEXT tag MARKERS (`[note-a-3-data:{'section_id':'12'}:data]`) keep
 * their historical string serialization — those bytes live inside stored text
 * scalars and publication v1 LIKE-probes them. Only the resolved payload built
 * here is canonicalized.
 */

import { chargeRequestBudget } from '../../api/request_budget.ts';
import type { Locator, StoredSectionId } from '../../concepts/locator.ts';
import { compareLocators } from '../../concepts/locator.ts';
import type { MatrixRecord } from '../../db/matrix.ts';
import { readMatrixRecord } from '../../db/matrix.ts';
import type { ApiNotice } from '../../errors/schema.ts';
import { getEffectivePropertiesByTipo, resolveDataTipo } from '../../ontology/alias.ts';
import { findRecordTable, getModelByTipo } from '../../ontology/resolver.ts';
import { currentDataLang } from '../../resolve/request_lang.ts';
import { scanMarks } from '../../resolve/tr_mark_scan.ts';
import { NOTE_SHAPE } from '../../resolve/tr_marks.ts';
import { noteFrontierRefusal } from '../../security/frontier_scope.ts';
import type { Principal } from '../../security/permissions.ts';
import { doorComponentAllowed, type ReadDoorScope } from '../../security/read_door.ts';
import { principalCanAccessRecord } from '../../security/record_scope.ts';
import { getTermByLocator } from '../../ts_object/term_resolver.ts';
import { getComponentModel, getRenderClass } from '../registry.ts';
import type { RenderClass } from '../types.ts';
import {
	normalizeTagLocator,
	readComponentItemsForLang,
	readTagLocatorsOnRecord,
	type TagLocator,
} from './tag_locators.ts';
import type { PersonTagElement } from './tags_persons.ts';

/** component_publication 'yes' term (dd64/1) — a `type:'bool'` note ddo is true. */
const PUBLICATION_YES_ID = '1';

/** `properties.tags_index` / `properties.tags_reference`. */
interface TagsPointerConfig {
	/** The component holding the tag locators (a portal / autocomplete_hi). */
	tipo?: string;
}

/** One entry of `properties.tags_notes[<section_tipo>]`. */
interface NoteDdo {
	/** Output key on the note object ('title', 'body', 'publishable', …). */
	id?: string;
	/** 'text' → raw values; 'bool' → publication-state boolean. */
	type?: string;
	component_tipo?: string;
	section_tipo?: string;
}

interface TextAreaTagProperties {
	tags_index?: TagsPointerConfig;
	tags_reference?: TagsPointerConfig;
	tags_notes?: Record<string, NoteDdo[]>;
	tags_persons?: Record<string, import('./tags_persons.ts').TagsPersonsConfigEntry[]>;
}

/** A stored tag locator (tag_locators.ts), re-exported for this feed's importers. */
export type { TagLocator };

/** One resolved index/reference tag: the stored locator + its term label. */
export interface TagTermElement {
	data: TagLocator;
	label: string | null;
}

/**
 * One resolved annotation: the note locator + one key per note ddo, plus the
 * RENDER CLASS of every text ddo (P3-1, WC-2026-12-20-note-render-class): the
 * class of the component the ddo reads, so the client renders `body` as markup
 * only when it IS rich text (sanitized on save) — a ddo map pointing `body` at
 * a plain-text component renders escaped. Absent key → the client escapes.
 */
export interface NoteElement {
	data: TagLocator;
	render_class?: Record<string, RenderClass>;
	[ddoId: string]: unknown;
}

/** Keys the note object owns itself: a ddo id spelling one is never written over it. */
const NOTE_RESERVED_KEYS: ReadonlySet<string> = new Set(['data', 'render_class']);

export interface TagsInfo {
	tags_index?: TagTermElement[];
	tags_reference?: TagTermElement[];
	tags_notes?: NoteElement[];
	tags_persons?: PersonTagElement[];
}

/** The record coordinates a tags_info build runs against. */
export interface TagsInfoHost {
	/** The text_area component tipo (whose properties declare the tag config). */
	tipo: string;
	section_tipo: string;
	/**
	 * The HOST is always a matrix record, so its address is an int
	 * (WC-2026-08-10-section-id-int-canonical): the one caller —
	 * dd_component_text_area_api.get_tags_info — coerces at the door.
	 */
	section_id: number;
}

/** The door name every hop refusal of this feed is logged under. */
const TAGS_INFO_DOOR = 'dd_component_text_area_api.get_tags_info';

/**
 * Every well-formed ddo's (note section, component) pair is readable — the
 * read door records each refusal itself.
 */
async function noteDdosGranted(
	scope: ReadDoorScope,
	locator: TagLocator,
	ddoMap: readonly NoteDdo[],
): Promise<boolean> {
	for (const ddo of ddoMap) {
		if (!isNoteDdo(ddo)) continue;
		const allowed = await doorComponentAllowed(scope, {
			sectionTipo: locator.section_tipo,
			componentTipo: ddo.component_tipo,
			sectionId: locator.section_id,
		});
		if (!allowed) return false;
	}
	return true;
}

/** A ddo that names both its output key and its component. */
function isNoteDdo(
	ddo: NoteDdo | undefined,
): ddo is NoteDdo & { id: string; component_tipo: string } {
	return typeof ddo?.id === 'string' && typeof ddo.component_tipo === 'string';
}

/**
 * May the caller read this NOTE record through its ddo map? Every ddo's
 * (note section, component) pair (section >= 1 + the component's own grant)
 * AND the record scope. Internal reads (no principal) gate nothing.
 */
async function noteReadable(
	scope: ReadDoorScope,
	locator: TagLocator,
	ddoMap: readonly NoteDdo[],
): Promise<boolean> {
	const principal = scope.principal;
	if (principal === undefined) return true;
	if (!(await noteDdosGranted(scope, locator, ddoMap))) return false;
	const id = Number(locator.section_id);
	if (
		Number.isInteger(id) &&
		(await principalCanAccessRecord(locator.section_tipo, id, principal))
	) {
		return true;
	}
	noteFrontierRefusal(
		{ principal, surface: 'door', door: scope.door },
		{
			surface: 'door',
			door: scope.door,
			sectionTipo: locator.section_tipo,
			sectionId: locator.section_id,
			key: 'record',
		},
	);
	return false;
}

/** Read one record; a section with no table in this version has none (RDA-1568: one tag never fails the rest). */
async function readRecord(sectionTipo: string, sectionId: StoredSectionId) {
	const table = await findRecordTable(sectionTipo);
	if (table === null) return null;
	return readMatrixRecord(table, sectionTipo, Number(sectionId));
}

/**
 * The raw tag locators of one tag type (PHP get_component_tags_data): the data
 * of the component named by `properties.tags_<type>.tipo`, read on the HOST
 * record (tag_locators.ts — shared with the edit-read tag-integrity repair).
 */
async function readTagLocators(
	config: TagsPointerConfig | undefined,
	_host: TagsInfoHost,
	hostRecord: MatrixRecord | null,
): Promise<TagLocator[]> {
	const componentTipo = config?.tipo;
	if (typeof componentTipo !== 'string' || componentTipo === '') return [];
	if (hostRecord === null) return [];
	return readTagLocatorsOnRecord(hostRecord, componentTipo);
}

/**
 * Index/reference tags resolved to their thesaurus term (PHP
 * get_tags_data_as_terms, 'array' format). The term resolves through the
 * shared resolver every relation list uses, so a tag shows the same label as
 * the record does everywhere else.
 */
async function buildTagsAsTerms(
	config: TagsPointerConfig | undefined,
	host: TagsInfoHost,
	hostRecord: MatrixRecord | null,
	lang: string,
): Promise<TagTermElement[]> {
	const locators = await readTagLocators(config, host, hostRecord);
	// Each DISTINCT term resolved once and WEIGHED BEFORE THE WORK (RCZ-105,
	// RCY-130 class): N copies of one locator were N resolutions, uncharged. One
	// element per stored locator still (the wire is unchanged).
	const terms = new Map<string, TermLocator>();
	for (const locator of locators) {
		const term = termLocatorOf(locator);
		terms.set(termKeyOf(term), term);
	}
	chargeRequestBudget(terms.size * TAG_TERM_UNITS, 'tags_info.terms');
	const labels = new Map<string, Awaited<ReturnType<typeof getTermByLocator>>>();
	for (const [key, term] of terms) labels.set(key, await getTermByLocator(term, lang, true));
	return locators.map((locator) => ({
		data: locator,
		label: labels.get(termKeyOf(termLocatorOf(locator))) ?? null,
	}));
}

/** One distinct term resolution of a tag (RCZ-105) — the budget's unit for it. */
export const TAG_TERM_UNITS = 10;

type TermLocator = { section_tipo: string; section_id: StoredSectionId; component_tipo?: string };

/** The term a tag locator resolves: PHP set its component_tipo from from_component_tipo. */
function termLocatorOf(locator: TagLocator): TermLocator {
	return {
		section_tipo: locator.section_tipo,
		section_id: locator.section_id,
		component_tipo:
			typeof locator.from_component_tipo === 'string'
				? locator.from_component_tipo
				: locator.component_tipo,
	};
}

/** section_id as the locator law compares it: trimmed numeric text as a number, else the text. */
function looseSectionIdKey(sectionId: unknown): string {
	const text = String(sectionId).trim();
	const number = Number(text);
	return text !== '' && Number.isFinite(number) ? String(number) : String(sectionId);
}

/** The dedup key: section_tipo strict, section_id loose (the locator law), component_tipo. */
function termKeyOf(term: TermLocator): string {
	return `${term.section_tipo}\u0000${looseSectionIdKey(term.section_id)}\u0000${term.component_tipo ?? ''}`;
}

/**
 * The annotations of a transcription (PHP get_annotations): scan the text for
 * `[note-…-data:<locator>:data]` marks and resolve each note RECORD through
 * the `tags_notes` ddo_map.
 *
 * The mark payload is JSON with `"` written as `'` (the tag lives in an HTML5
 * data- attribute on the client, so it cannot carry double quotes) — swap them
 * back before parsing, exactly as the client does.
 *
 * A note whose mark is malformed is SKIPPED (PHP logged and continued); the
 * client additionally filters null holes out of this array.
 */
async function buildAnnotations(
	config: Record<string, NoteDdo[]>,
	rawValues: string[],
	lang: string,
	scope: ReadDoorScope,
): Promise<{ notes: NoteElement[]; withheld: StoredSectionId[] }> {
	const notes = distinctNoteLocators(config, rawValues);
	// WEIGHED BEFORE THE WORK (RCY-130, D2): each distinct note costs a grant,
	// a scope probe and a record read — charged on the request budget first.
	chargeRequestBudget(notes.length * NOTE_RESOLUTION_UNITS, 'tags_info.notes');
	const annotations: NoteElement[] = [];
	const withheld: StoredSectionId[] = [];
	for (const { locator, ddoMap } of notes) {
		// THE NOTE HOP: a note the caller may not read is dropped and NAMED.
		if (!(await noteReadable(scope, locator, ddoMap))) {
			withheld.push(locator.section_id);
			continue;
		}
		annotations.push(await resolveNote(locator, ddoMap, lang));
	}
	return { notes: annotations, withheld };
}

/** One distinct note record's weight on the request budget (grant + scope probe + read + ddo items). */
export const NOTE_RESOLUTION_UNITS = 100;

/**
 * Every DISTINCT note a text's marks name, in first-mark order (RCY-130 — the
 * RCX-105 dedupe extractTagLocators already does for svg locators): N copies of
 * one `[note-…]` mark are ONE note, resolved once and served once. Identity =
 * the note record's address (the locator law's canonical id). A malformed mark
 * or a section the `tags_notes` map does not declare is skipped (PHP).
 */
function distinctNoteLocators(
	config: Record<string, NoteDdo[]>,
	rawValues: string[],
): NoteTarget[] {
	const notes = new Map<string, NoteTarget>();
	for (const rawValue of rawValues) {
		for (const note of declaredNotesOf(config, rawValue)) {
			const key = `${note.locator.section_tipo}|${String(note.locator.section_id)}`;
			if (!notes.has(key)) notes.set(key, note);
		}
	}
	return [...notes.values()];
}

/** A note mark resolved to its locator and the `tags_notes` ddo_map of its section. */
interface NoteTarget {
	locator: TagLocator;
	ddoMap: NoteDdo[];
}

/** Every note mark of ONE text whose section `tags_notes` declares, in mark order. */
function declaredNotesOf(config: Record<string, NoteDdo[]>, rawValue: unknown): NoteTarget[] {
	if (typeof rawValue !== 'string' || rawValue === '') return [];
	const notes: NoteTarget[] = [];
	for (const match of scanMarks(rawValue, NOTE_SHAPE)) {
		const note = declaredNote(config, match.payload ?? '');
		if (note !== null) notes.push(note);
	}
	return notes;
}

/** One note mark's target, or null when it is malformed or its section is not declared. */
function declaredNote(config: Record<string, NoteDdo[]>, payload: string): NoteTarget | null {
	const locator = noteMarkLocator(payload);
	const ddoMap = locator === null ? undefined : config[locator.section_tipo];
	return locator !== null && Array.isArray(ddoMap) ? { locator, ddoMap } : null;
}

/** A note mark's payload as its normalized locator, or null when it is empty or malformed. */
function noteMarkLocator(payload: string): TagLocator | null {
	if (payload === '') return null;
	try {
		return normalizeTagLocator(JSON.parse(payload.replace(/'/g, '"')) as Record<string, unknown>);
	} catch {
		return null; // malformed mark payload — not a reason to fail the view
	}
}

/** The value of a ddo when the note record does not exist (PHP defaults). */
function emptyNoteValue(ddo: NoteDdo): boolean | never[] {
	return ddo.type === 'bool' ? false : [];
}

/** One ddo's value out of the note record's stored items. */
function noteValue(ddo: NoteDdo, items: unknown[]): unknown {
	if (ddo.type === 'bool') {
		// component_publication: the 'yes' term is section_id 1 (PHP
		// compared ONLY section_id here, so the reference locator does
		// too — via the locator law's own comparator, which gives the
		// loose-numeric semantics a stored '01' needs).
		const first = items[0] as Locator | undefined;
		return (
			first !== undefined &&
			first !== null &&
			compareLocators(first, { section_tipo: first.section_tipo, section_id: PUBLICATION_YES_ID }, [
				'section_id',
			])
		);
	}
	// WC-077: literal ddos emit STRING values, not stored items — the
	// client renders them directly (`note.title.join(' | ')`).
	return items.map((item) => {
		if (item !== null && typeof item === 'object') {
			const value = (item as { value?: unknown }).value;
			return typeof value === 'string' ? value : (value ?? '');
		}
		return item;
	});
}

/**
 * One AUTHORIZED note record resolved through its `tags_notes` ddo_map — every
 * ddo id becomes a key; an absent record yields the per-type empty defaults.
 */
async function resolveNote(
	locator: TagLocator,
	ddoMap: NoteDdo[],
	lang: string,
): Promise<NoteElement> {
	const renderClass: Record<string, RenderClass> = {};
	const note: NoteElement = { data: locator, render_class: renderClass };
	const noteRecord = await readRecord(locator.section_tipo, locator.section_id);
	for (const ddo of ddoMap) {
		// a ddo id that names the locator or the class map would replace it
		if (!isNoteDdo(ddo) || NOTE_RESERVED_KEYS.has(ddo.id)) continue;
		note[ddo.id] =
			noteRecord === null
				? emptyNoteValue(ddo)
				: noteValue(ddo, await readComponentItemsForLang(noteRecord, ddo.component_tipo, lang));
		if (ddo.type !== 'bool') renderClass[ddo.id] = await noteRenderClass(ddo.component_tipo);
	}
	return note;
}

/**
 * The render class of the component a text ddo reads — its model's descriptor
 * facet (the same class save_component.ts sanitizes 'html' by). A tipo with no
 * model, or a model that is no registered component, is 'text': escaping is the
 * one default that cannot turn a value into markup.
 */
async function noteRenderClass(componentTipo: string): Promise<RenderClass> {
	const model = await getModelByTipo(componentTipo);
	if (model === null || getComponentModel(model) === undefined) return 'text';
	return getRenderClass(model);
}

/**
 * An index / reference type: ABSENT (undefined) when the install does not
 * configure it (PHP `isset`) or when the host tag-source hop is refused (the
 * read door records the refusal); else its marks resolved to terms.
 */
async function buildPointerTags(
	config: TagsPointerConfig | undefined | null,
	scope: ReadDoorScope,
	host: TagsInfoHost,
	hostRecord: MatrixRecord | null,
	lang: string,
): Promise<TagTermElement[] | undefined> {
	if (config === undefined || config === null) return undefined;
	if (!(await tagSourceReadable(scope, config, host))) return undefined;
	return buildTagsAsTerms(config, host, hostRecord, lang);
}

/**
 * The HOST tag-source hop of an index/reference type: the component named by
 * `tags_<type>.tipo` is a component of the host section and needs its own pair
 * grant. Refused (recorded loudly by the read door) → false, the key is absent.
 */
async function tagSourceReadable(
	scope: ReadDoorScope,
	config: TagsPointerConfig,
	host: TagsInfoHost,
): Promise<boolean> {
	if (scope.principal === undefined) return true;
	if (typeof config.tipo !== 'string' || config.tipo === '') return true; // nothing is read
	return doorComponentAllowed(scope, {
		sectionTipo: host.section_tipo,
		componentTipo: config.tipo,
		sectionId: host.section_id,
	});
}

/**
 * The persons feed (same producer as the EDIT emit feed, tags_persons.ts), fed
 * by the host's referencing RECORDS — the bounded feed (RCY-130): at most
 * RELATED_FEED_CEILING, scoped to the caller (F2: an out-of-scope referencing
 * record never feeds the list; undefined = internal read). Only the locators
 * are read — no relation-list cell is resolved for a list that shows none. A
 * cut feed owes one `search.page_clamped` notice.
 */
async function buildPersonsFeed(
	config: NonNullable<TextAreaTagProperties['tags_persons']>,
	host: TagsInfoHost,
	hostRecord: MatrixRecord | null,
	lang: string,
	scope: ReadDoorScope,
): Promise<{ elements: PersonTagElement[]; notices: ApiNotice[] }> {
	const { relatedRecordsFeed, relatedFeedClampedNotice } = await import(
		'../../resolve/related_sections.ts'
	);
	const { buildTagsPersons } = await import('./tags_persons.ts');
	// Canonical address in, canonical addresses out — the related locators become
	// the persons-feed grouping keys (the host id is coerced at the API door).
	const { records, clamped } = await relatedRecordsFeed(
		[{ section_tipo: host.section_tipo, section_id: host.section_id }],
		{ callerTipo: host.section_tipo, lang, sectionTipos: 'all', principal: scope.principal },
	);
	const elements = await buildTagsPersons(
		config,
		{ section_tipo: host.section_tipo, section_id: host.section_id },
		hostRecord,
		records,
		// Each owner's persons component needs its own pair grant.
		scope,
	);
	return { elements, notices: clamped ? [relatedFeedClampedNotice(scope.door)] : [] };
}

/**
 * The full tags_info payload for one text_area record.
 *
 * @param types the requested tag types (PHP `options.ar_type`), e.g.
 *   ['index','note','reference']. An unknown type resolves nothing and is
 *   reported back so the caller can say so out loud instead of serving a
 *   silently narrower payload.
 * @param principal the caller every hop is gated for (module header). REQUIRED
 *   positionally so no caller can forget it (the F2 shape); `undefined` is an
 *   explicit internal read.
 */
export async function buildTagsInfo(
	types: readonly string[],
	host: TagsInfoHost,
	lang: string = currentDataLang(),
	principal: Principal | undefined,
): Promise<{
	tags_info: TagsInfo;
	unknown_types: string[];
	withheld_notes: StoredSectionId[];
	/** A cut persons feed's `search.page_clamped` (RCY-130) — joined into the envelope. */
	notices: ApiNotice[];
}> {
	const scope: ReadDoorScope = { principal, door: TAGS_INFO_DOOR };
	const properties = ((await getEffectivePropertiesByTipo(host.tipo)) ??
		{}) as TextAreaTagProperties;
	const hostRecord = await readRecord(host.section_tipo, host.section_id);
	const tagsInfo: TagsInfo = {};
	const unknownTypes: string[] = [];
	const withheldNotes: StoredSectionId[] = [];
	const notices: ApiNotice[] = [];

	// Each DISTINCT type once (RCX-002 sibling): `ar_type` is a client list, and
	// 60k copies of 'index' ran buildPointerTags 60k times for one record.
	for (const type of new Set(types)) {
		switch (type) {
			case 'index': {
				const terms = await buildPointerTags(properties.tags_index, scope, host, hostRecord, lang);
				if (terms !== undefined) tagsInfo.tags_index = terms;
				break;
			}
			case 'reference': {
				const terms = await buildPointerTags(
					properties.tags_reference,
					scope,
					host,
					hostRecord,
					lang,
				);
				if (terms !== undefined) tagsInfo.tags_reference = terms;
				break;
			}
			case 'note':
				if (properties.tags_notes !== undefined && properties.tags_notes !== null) {
					// The notes live in the TEXT of the transcription itself.
					const rawValues =
						hostRecord === null
							? []
							: (
									await readComponentItemsForLang(
										hostRecord,
										await resolveDataTipo(host.tipo),
										lang,
									)
								).map((item) => {
									if (item !== null && typeof item === 'object') {
										const value = (item as { value?: unknown }).value;
										return typeof value === 'string' ? value : '';
									}
									return typeof item === 'string' ? item : '';
								});
					const annotations = await buildAnnotations(properties.tags_notes, rawValues, lang, scope);
					tagsInfo.tags_notes = annotations.notes;
					withheldNotes.push(...annotations.withheld);
				}
				break;
			case 'person':
				if (properties.tags_persons !== undefined && properties.tags_persons !== null) {
					const persons = await buildPersonsFeed(
						properties.tags_persons,
						host,
						hostRecord,
						lang,
						scope,
					);
					tagsInfo.tags_persons = persons.elements;
					notices.push(...persons.notices);
				}
				break;
			default:
				unknownTypes.push(type);
		}
	}

	return {
		tags_info: tagsInfo,
		unknown_types: unknownTypes,
		withheld_notes: withheldNotes,
		notices,
	};
}

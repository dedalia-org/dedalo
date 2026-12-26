/**
 * component_text_area emit hook (audit S2-24; extracted verbatim from
 * section/read.ts):
 * - LIST values render embedded Dédalo tags to `<img>` HTML and are THEN
 *   HTML-truncated (PHP get_list_value :1928-1937 — TR::add_tag_img_on_the_fly
 *   first, truncate_html(max_chars=130) second, so a tag never splits);
 * - the item ALWAYS carries the fallback_value key (PHP
 *   component_text_area_json attaches it unconditionally — explicit null when
 *   the value is present or no cross-lang fallback exists; other literals
 *   attach it only when a fallback resolved). In LIST mode too the trigger is
 *   the slice's EMPTINESS (owner C40 2026-11-13; PHP's list counted items);
 * - EDIT fallbacks are placeholder TEXT (PHP get_fallback_edit_value: marks
 *   deleted, tags stripped, 700 chars — shapeEditFallback);
 * - LIST values follow the record's ORIGINAL language (the related
 *   component_select_lang, e.g. rsc263), equivalence-aware.
 */

import type { StoredSectionId } from '../../concepts/locator.ts';
import type { TagLocatorAccess } from '../../media/tag_locator.ts';
import { appServedMediaSrc } from '../../media/web_base_src.ts';
import type { DataItem } from '../../resolve/component_data.ts';
import { readStoredComponentItems } from '../../resolve/component_data.ts';
import { stripTags } from '../../resolve/html_text.ts';
import type { RelatedSectionsResult } from '../../resolve/related_sections.ts';
import { deleteMarks } from '../../resolve/tr_marks.ts';
import { truncateHtml } from '../../resolve/truncate_html.ts';
import { closeAtDataState, sanitizeRichText } from '../../security/html_sanitize.ts';
import type { Principal } from '../../security/permissions.ts';
import type { ComponentEmitHook, EmitHookContext } from '../emit_hooks.ts';
import { getOriginalLang, resolveRecordTextLang } from './original_lang.ts';
import {
	createSvgTagPathMemo,
	renderTagsWithResolvedSvg,
	type SvgTagPathMemo,
} from './tag_html.ts';
import { repairBrokenTags } from './tag_integrity.ts';
import { readerTagLocatorAccess } from './tag_locator_access.ts';

/** text_area list values are HTML-truncated (PHP get_list_value max_chars=130). */
const TEXT_AREA_LIST_MAX_CHARS = 130;

/**
 * Max raw chars any served-preview text processor sees — list, edit fallback
 * AND the indexation grid's untagged fragment (DOS-01).
 */
const LIST_SOURCE_CAP = 16 * 1024;

/**
 * The per-read svg-tag path memo, on the emission's scratch (one per read —
 * never module state; see EmissionContext). A list of N records whose
 * transcripts point at the same few glyph records resolves each locator once.
 */
const SVG_TAG_MEMO = Symbol('component_text_area.svg_tag_memo');

/**
 * What a served preview resolves svg glyphs with: the read's path memo and the
 * READER's access (RCY-063 — both per read, so a verdict or a path never
 * crosses readers).
 */
export interface ServedGlyphs {
	readonly memo: SvgTagPathMemo;
	readonly reader: TagLocatorAccess;
}

/** The READ door a served svg glyph's record passes (RCY-063). */
export const SERVED_SVG_GLYPH_DOOR = 'section.emit.text_area_svg_glyph';

/**
 * The emission reader's glyph access, ONE per read on the emission's scratch
 * (its verdicts memoized there — the principal is the read's). No principal =
 * every glyph refused (EmitHookContext.principal: fail CLOSED).
 */
const SVG_GLYPH_READER = Symbol('component_text_area.svg_glyph_reader');

function svgGlyphReaderOf(context: EmitHookContext): TagLocatorAccess {
	let reader = context.emission.scratch.get(SVG_GLYPH_READER) as TagLocatorAccess | undefined;
	if (reader === undefined) {
		reader = readerTagLocatorAccess(context.principal, SERVED_SVG_GLYPH_DOOR);
		context.emission.scratch.set(SVG_GLYPH_READER, reader);
	}
	return reader;
}

function svgTagMemoOf(context: EmitHookContext): SvgTagPathMemo {
	let memo = context.emission.scratch.get(SVG_TAG_MEMO) as SvgTagPathMemo | undefined;
	if (memo === undefined) {
		memo = createSvgTagPathMemo();
		context.emission.scratch.set(SVG_TAG_MEMO, memo);
	}
	return memo;
}

/** An inline raster image: its base64 is no text, and can fill the cap alone. */
const INLINE_RASTER = /data:image\/[a-z]{2,8};base64,[A-Za-z0-9+/=]+/gi;
/** A shorter one stays as it is. */
const LARGE_RASTER = 256;

/** What stands for it in a capped preview: one transparent pixel. */
const BLANK_RASTER =
	'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

/**
 * The prefix of a stored rich text its previews are made from: at most
 * LIST_SOURCE_CAP characters, and never ending inside a tag the cut split. `cut` =
 * text was left out, so the preview must say so. The cap counts TEXT AND TAGS: an
 * inline image's bytes go first, or one pasted picture hid every word after it
 * (RDA-664).
 */
export function cappedSource(value: string): { html: string; cut: boolean } {
	if (value.length <= LIST_SOURCE_CAP) return { html: value, cut: false };
	const light = value.replace(INLINE_RASTER, (raster) =>
		raster.length < LARGE_RASTER ? raster : BLANK_RASTER,
	);
	if (light.length <= LIST_SOURCE_CAP) return { html: light, cut: false };
	return { html: closeAtDataState(light.slice(0, LIST_SOURCE_CAP)), cut: true };
}

/**
 * THE SERVED TEXT PREVIEW (T2-D03-b) — the ONE way a stored rich text becomes a
 * truncated fragment for the engine's own client, in this order:
 *   1. REBASE its media src onto webBase (web_base_src.ts appServedMediaSrc —
 *      the stored form is same-origin relative, WC-042);
 *   2. RENDER its Dédalo tags to `<img>` (svg glyph URLs rooted on webBase too);
 *   3. HTML-TRUNCATE to `maxChars` (so a tag is never split);
 *   4. SANITIZE the fragment (RDA-045): the client joins it with its neighbours
 *      and assigns the string to innerHTML, so it must END IN THE DATA STATE
 *      whatever was stored — an open attribute would swallow the separator and
 *      turn the next entry's attribute text into live markup (SEC7-040).
 * Every caller that truncates served rich text goes through here: a caller of
 * truncateHtml on a raw stored value skips step 1 and serves a relative src
 * the app origin cannot resolve on a split-origin install. (The list
 * fallback did exactly that.)
 */
export async function servedTextPreview(
	value: string,
	maxChars: number,
	glyphs: ServedGlyphs,
	/** The caller capped `value` itself ({@link cappedSource}) and left text out. */
	alreadyCut = false,
): Promise<string> {
	// DOS-01 (2026-07-28 audit): bound the input BEFORE the tag processors —
	// addTagImgOnTheFly's mark/HTML regexes, like truncateHtml, are super-linear
	// on adversarial CKEditor markup (a 200 KB value froze the loop ~19 s). A
	// preview is a few hundred chars, so capping a large prefix loses no preview
	// content. The svg pre-scan runs on the capped slice too.
	const { html: capped, cut } = cappedSource(value);
	// THE AUDIENCE: the engine's OWN client, so svg glyph URLs root on
	// config.media.webBase (split-origin installs — WC-042; see SvgTagAudience).
	// The path itself is the locator's full media path (T0-10,
	// WC-2026-11-11-svg-tag-url-full-media-path), resolved only for a locator
	// whose record the READER may read (RCY-063, WC-2026-12-13-svg-glyph-reader-gated).
	const rendered = await renderTagsWithResolvedSvg(
		appServedMediaSrc(capped),
		{ audience: 'served', reader: glyphs.reader },
		glyphs.memo,
	);
	return sanitizeRichText(truncateHtml(maxChars, rendered, '...', cut || alreadyCut));
}

/** The LIST rendering of one stored string (the 130-char served preview). */
function renderListString(value: string, context: EmitHookContext): Promise<string> {
	return servedTextPreview(value, TEXT_AREA_LIST_MAX_CHARS, {
		memo: svgTagMemoOf(context),
		reader: svgGlyphReaderOf(context),
	});
}

/** PHP get_fallback_edit_value max_chars: the edit placeholder's length. */
const TEXT_AREA_EDIT_FALLBACK_MAX_CHARS = 700;

/**
 * Cut plain text at the last space before `maxChars` and mark the cut with
 * `...` (PHP component_string_common::truncate_text). Counted in CODE POINTS:
 * PHP measured the "is it longer?" test in BYTES, so a multibyte text well
 * under the limit lost its last word — not reproduced.
 */
function truncatePlainText(text: string, maxChars: number, sourceCut: boolean): string {
	const chars = [...text];
	if (chars.length <= maxChars) return sourceCut && text !== '' ? `${text}...` : text;
	const head = chars.slice(0, maxChars);
	const lastSpace = head.lastIndexOf(' ');
	const cut = (lastSpace === -1 ? head : head.slice(0, lastSpace)).join('');
	return cut === '' ? cut : `${cut}...`;
}

/**
 * EDIT fallback entries as PHP get_fallback_edit_value shapes them (T2-SL-5):
 * the placeholder is TEXT — Dédalo marks deleted, every tag stripped, cut at
 * 700 chars on a word; an entry with no text carries `null`. The raw stored
 * value used to be sent: bracket marks as literals, markup, any length.
 */
export function shapeEditFallback(entries: unknown[]): unknown[] {
	return entries.map((entry) => {
		if (entry === null || typeof entry !== 'object') return entry;
		const text = itemText(entry);
		if (text === null) return { ...(entry as object), value: null };
		// DOS-01 (B3 review M1): bound the source BEFORE the mark/tag passes.
		// The mark scan is linear since RCD-02b (it froze the loop ~27 s on 1 MB
		// of unterminated openers); the cap stays as defence in depth for the
		// other passes. The placeholder is 700 chars, so the same 16 KB prefix
		// the list preview sees is plenty.
		const { html: capped, cut } = cappedSource(text);
		const value = truncatePlainText(
			stripTags(deleteMarks(capped)),
			TEXT_AREA_EDIT_FALLBACK_MAX_CHARS,
			cut,
		);
		return { ...(entry as object), value };
	});
}

/** The non-empty stored string of one item, or null when there is nothing to render. */
function itemText(item: unknown): string | null {
	if (item === null || typeof item !== 'object') return null;
	const text = (item as { value?: unknown }).value;
	return typeof text === 'string' && text !== '' ? text : null;
}

/** LIST fallback entries with their text rendered (non-text entries untouched). */
async function renderListEntries(entries: unknown[], context: EmitHookContext): Promise<unknown[]> {
	const rendered: unknown[] = [];
	for (const entry of entries) {
		const text = itemText(entry);
		rendered.push(
			text === null
				? entry
				: { ...(entry as object), value: await renderListString(text, context) },
		);
	}
	return rendered;
}

/**
 * One stored item as served: its media src rebased and, in list mode, rendered
 * to the list string. Returns the SAME item reference when nothing changed, so
 * the caller can hand back the untouched value.
 */
async function serveTextItem(item: unknown, context: EmitHookContext): Promise<unknown> {
	const text = itemText(item);
	if (text === null) return item;
	// Stored media src are relative; this client may load media from another
	// origin (TODO-067, WC-042). LIST: the served preview (it rebases first).
	const next =
		context.ddoMode === 'list' ? await renderListString(text, context) : appServedMediaSrc(text);
	if (next === text) return item;
	return { ...(item as object), value: next };
}

/** The text_area `properties` the EDIT decoration reads. */
interface TextAreaEditProperties {
	tags_index?: { tipo?: unknown } | null;
	tags_draw?: { tipo?: unknown } | null;
	tags_persons?: Record<string, import('./tags_persons.ts').TagsPersonsConfigEntry[]> | null;
}

/** The tag ids of the locators a `tags_<type>` pointer names, on the host record. */
async function locatorTagIds(
	pointer: { tipo?: unknown } | null | undefined,
	context: EmitHookContext,
): Promise<string[]> {
	const tipo = pointer?.tipo;
	if (typeof tipo !== 'string' || tipo === '') return [];
	const { readTagLocatorsOnRecord } = await import('./tag_locators.ts');
	const locators = await readTagLocatorsOnRecord(context.record, tipo);
	return locators.flatMap((locator) => (locator.tag_id === undefined ? [] : [locator.tag_id]));
}

/**
 * TAG INTEGRITY on EDIT (PHP component_text_area_json → fix_broken_index_tags;
 * WC-2026-11-13-text-area-broken-tag-repair): a text_area declaring
 * `tags_index` and/or `tags_draw` serves each stored text with its unpaired
 * index marks completed and its orphan index/draw locators prepended, all in
 * state `d` (blue) — see tag_integrity.ts. Both doors: the save echo REPLACES
 * the client's data, and PHP's echo ran the same controller. Nothing is saved.
 * A repaired text is never empty, so — as PHP computed the fallback AFTER the
 * repair — it carries no cross-lang fallback.
 */
async function repairTagIntegrity(
	item: DataItem,
	props: TextAreaEditProperties | null,
	context: EmitHookContext,
): Promise<void> {
	if (!hasTagPointers(props) || !Array.isArray(item.entries)) return;
	const indexIds = await locatorTagIds(props?.tags_index, context);
	const drawIds = await locatorTagIds(props?.tags_draw, context);
	let changed = false;
	const repaired = item.entries.map((entry) => {
		const text = itemText(entry);
		if (text === null) return entry;
		const repair = repairBrokenTags(text, indexIds, drawIds);
		if (repair.text === text) return entry;
		changed = true;
		return { ...(entry as object), value: repair.text };
	});
	if (!changed) return;
	item.entries = repaired;
	item.fallback_value = null;
}

/** PHP `isset($properties->tags_index) || isset($properties->tags_draw)`. */
function hasTagPointers(props: TextAreaEditProperties | null): boolean {
	return (
		(props?.tags_index !== undefined && props.tags_index !== null) ||
		(props?.tags_draw !== undefined && props.tags_draw !== null)
	);
}

/**
 * EDIT items of a text_area whose ontology declares `properties.tags_persons`
 * carry the transcription person helpers (PHP component_text_area_json.php:
 * 130-189): `tags_persons` (the per-person insert buttons / Ctrl+<n> feed) and
 * `related_sections` (the persons modal's record grouping + the print header).
 *
 * SCOPED to the reader (RCD-03, WC-2026-11-28-text-area-emit-persons-scoped) —
 * the SAME producer and scope as its gated twins, related_search
 * (WC-2026-10-22-related-search-one-scope) and get_tags_info
 * (WC-2026-11-10-tags-info-read-door): a referencing record outside the
 * reader's scope is absent (pointer and cells, cut in SQL); each owner's
 * persons component needs its pair grant (a refused owner is skipped and the
 * response owes one perm.out_of_scope notice). No principal = FAIL CLOSED: the
 * WC-065 sections item with `value: []` and no persons — never an unscoped read.
 * BOUNDED (RCY-130): the referencing records are the related FEED — at most
 * RELATED_FEED_CEILING, a cut feed owes one `search.page_clamped` notice.
 */
async function attachTagsPersons(
	item: DataItem,
	props: TextAreaEditProperties | null,
	context: EmitHookContext,
): Promise<void> {
	if (props?.tags_persons === undefined || props.tags_persons === null) return;
	const principal = context.principal;
	if (principal === undefined) {
		item.related_sections = closedRelatedSections(context.row.section_tipo);
		item.tags_persons = [];
		return;
	}
	const { related, locators } = await scopedRelatedSections(context, principal);
	const { buildTagsPersons } = await import('./tags_persons.ts');
	const { frontierRefusalsNoted } = await import('../../security/frontier_scope.ts');
	// noted, not the array's length: a repeat refusal is noted but not re-stored (RCZ-091)
	const refusalsBefore = frontierRefusalsNoted();
	item.related_sections = related;
	item.tags_persons = await buildTagsPersons(
		props.tags_persons,
		context.row,
		context.record,
		locators,
		{ principal, door: TAGS_PERSONS_EMIT_DOOR },
	);
	await notePersonsNarrowing(context, refusalsBefore);
}

/**
 * The host's referencing records within the reader's scope + their locators —
 * the BOUNDED feed (RCY-130): at most RELATED_FEED_CEILING records; a cut feed
 * owes the response one `search.page_clamped` notice (never silent).
 */
async function scopedRelatedSections(
	context: EmitHookContext,
	principal: Principal,
): Promise<{
	related: RelatedSectionsResult;
	// Canonical ids (WC-2026-08-10-section-id-int-canonical); the persons feed
	// re-canonicalizes anyway, so pre-sweep strings arriving here are harmless.
	locators: { section_tipo: string; section_id: StoredSectionId }[];
}> {
	const { buildRelatedSectionsFeed, relatedFeedClampedNotice } = await import(
		'../../resolve/related_sections.ts'
	);
	const { related, clamped } = await buildRelatedSectionsFeed(
		[{ section_tipo: context.row.section_tipo, section_id: context.row.section_id }],
		{
			callerTipo: context.row.section_tipo,
			lang: context.defaultLang,
			sectionTipos: 'all',
			principal,
		},
	);
	if (clamped)
		context.emission.nodes.addNotices([relatedFeedClampedNotice(TAGS_PERSONS_EMIT_DOOR)]);
	const sectionsEntry = related.data.find(
		(entry) => (entry as { typo?: string }).typo === 'sections',
	) as { value?: { section_tipo: string; section_id: StoredSectionId }[] } | undefined;
	return { related, locators: sectionsEntry?.value ?? [] };
}

/** A refused persons owner narrowed the feed: never silently — one notice per response. */
async function notePersonsNarrowing(
	context: EmitHookContext,
	refusalsBefore: number,
): Promise<void> {
	const { frontierRefusalsNoted, frontierRefusalNotice } = await import(
		'../../security/frontier_scope.ts'
	);
	if (frontierRefusalsNoted() === refusalsBefore) return;
	const notice = frontierRefusalNotice();
	if (notice !== undefined) context.emission.nodes.addNotices([notice]);
}

/** The frontier door name of the emit persons hop (log line + refusal record). */
const TAGS_PERSONS_EMIT_DOOR = 'section.emit.text_area_tags_persons';

/** The fail-closed related_sections: WC-065's always-present sections item, no hits. */
function closedRelatedSections(callerTipo: string): RelatedSectionsResult {
	return {
		context: [],
		data: [{ typo: 'sections', tipo: callerTipo, section_tipo: [], value: [] }],
	};
}

export const textAreaEmitHook: ComponentEmitHook = {
	/**
	 * ORIGINAL-LANGUAGE forcing for LIST values (PHP get_list_value :2519-2525):
	 * a text_area whose ontology relates a component_select_lang ("Original
	 * language" — interviews are recorded in different languages per record)
	 * reads its list value in the RECORD's language, not the menu's.
	 *
	 * EQUIVALENCE-AWARE: when the original-language slice itself is empty but a
	 * declared same-language sibling holds the text (rsc263 says lg-vlca, the
	 * transcript was typed under lg-cat — Català === Valencià), the sibling IS
	 * the record's language and is forced instead. Without this the text
	 * arrived as raw fallback: visible, but stripped of its tag rendering.
	 *
	 * Cheap by construction: the no-related-select-lang answer is
	 * ontology-cached, the locator and the slices live in the ALREADY-LOADED
	 * record, and the lg1 code map is a save-invalidated cache. Null = no
	 * forcing (v6 semantics).
	 */
	async resolveEmitLang(context: EmitHookContext): Promise<string | null> {
		if (context.ddoMode !== 'list') return null;
		return resolveRecordTextLang(
			context.ddo.tipo,
			context.row.section_tipo,
			context.row.section_id,
			context.record,
			await readStoredComponentItems(context.record, context.ddo.tipo, context.model),
			context.model,
		);
	},

	/**
	 * EDIT contexts carry the record's original language as
	 * `options.related_component_lang` (PHP component_text_area_json.php:61-69) —
	 * the key the transcription/indexation/lang tools read to open the component
	 * in the interview's own language. Null (no related select_lang, no value)
	 * emits no `options` key at all: the PHP wire shape.
	 */
	async resolveContextOptions(target: {
		tipo: string;
		sectionTipo: string;
		sectionId: number;
	}): Promise<Record<string, unknown> | null> {
		const originalLang = await getOriginalLang(target.tipo, target.sectionTipo, target.sectionId);
		return originalLang === null ? null : { related_component_lang: originalLang };
	},

	async transformValue(
		value: unknown[] | null,
		context: EmitHookContext,
	): Promise<unknown[] | null> {
		if (!Array.isArray(value)) return value;
		let changed = false;
		const served: unknown[] = [];
		for (const item of value) {
			const next = await serveTextItem(item, context);
			if (next !== item) changed = true;
			served.push(next);
		}
		// Unchanged (non-list, no media src to rebase) → the value itself, untouched.
		return changed ? served : value;
	},

	async decorateItem(item: DataItem, context: EmitHookContext): Promise<void> {
		// ALWAYS keyed (explicit null when absent). The LIST face judges EMPTINESS
		// like edit and every chain rung (owner C40, 2026-11-13 — PHP's list
		// triggered by item COUNT, so a cleared transcript stayed blank in lists;
		// WC-2026-11-12-lang-fallback-judges-emptiness addendum).
		item.fallback_value = (item.fallback_value as unknown[] | null | undefined) ?? null;
		// LIST fallbacks get the SAME rendering as list values (tags → <img>,
		// then truncate). transformValue only sees `value`, so a transcript that
		// surfaces through the cross-lang fallback used to reach the client with
		// raw [TC_…]/[index-…] literals — text without its tag representation.
		if (context.ddoMode === 'list' && Array.isArray(item.fallback_value)) {
			item.fallback_value = await renderListEntries(item.fallback_value, context);
		}

		if (context.ddoMode !== 'edit') return;
		if (Array.isArray(item.fallback_value)) {
			item.fallback_value = shapeEditFallback(item.fallback_value);
		}
		// Property-gated: the common case costs one cached ontology lookup.
		// Dynamic imports keep the cold path lazy and add no static edge into
		// the emit_hooks registry SCC.
		const { getEffectivePropertiesByTipo } = await import('../../ontology/alias.ts');
		const props = (await getEffectivePropertiesByTipo(
			context.ddo.tipo,
		)) as TextAreaEditProperties | null;
		await repairTagIntegrity(item, props, context);
		await attachTagsPersons(item, props, context);
	},
};

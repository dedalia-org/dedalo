/**
 * TEXT_AREA TAG → HTML — TR::add_tag_img_on_the_fly (shared/class.TR.php
 * :254-437) twin: Dédalo bracket tags embedded in a stored text value
 * ([geo..], [note..], [svg..], …) rendered to the `<img>`/`<reference>` HTML
 * the client expects. Lives in core (next to tag_grammar/tag_render/
 * tag_endpoint) because BOTH consumers need it and core must never import
 * src/diffusion/**:
 * - the list read path (component_text_area emit hook — PHP get_list_value
 *   :1928 converts before truncating);
 * - diffusion's parse_tag_to_html custom fn (src/diffusion/resolve/ddo_fns.ts
 *   re-exports and layers its html_entity_decode pass on top).
 */

import { config } from '../../../config/config.ts';
import { DedaloError, logError, toDedaloError } from '../../errors/index.ts';
import {
	resolveTagLocatorMediaPath,
	type TagLocator,
	type TagLocatorAccess,
	tagLocatorIdentity,
} from '../../media/tag_locator.ts';
import {
	createMarkIndex,
	type MarkIndex,
	type MarkMatch,
	type MarkShape,
	markAt,
	scanMarks,
} from '../../resolve/tr_mark_scan.ts';
import {
	DRAW_SHAPE,
	GEO_SHAPE,
	INDEX_IN_SHAPE,
	INDEX_OUT_SHAPE,
	LANG_SHAPE,
	NOTE_SHAPE,
	PAGE_SHAPE,
	PERSON_SHAPE,
	REFERENCE_IN_SHAPE,
	REFERENCE_OUT_SHAPE,
	SVG_SHAPE,
} from '../../resolve/tr_marks.ts';
import { escapeHtml } from '../../security/html_escape.ts';
import { dataStateChunks, exceedsMarkupLimit } from '../../security/html_scan.ts';

/** A tag-embedded svg locator ({'section_tipo':…} with single quotes). */
export type SvgTagLocator = TagLocator;

/**
 * WHO READS the rendered URL — the only thing the two svg URLs differ in (WC-042).
 *
 * - `served`: a cell THIS ENGINE SERVES TO ITS OWN BROWSER (the list read),
 *   rooted on `config.media.webBase` like every other media URL the client
 *   receives. An install may serve media from ANOTHER ORIGIN
 *   (`DEDALO_MEDIA_WEB_BASE`, app on :3500, Apache media on :8080); a
 *   root-relative src would resolve against the APP origin, which in
 *   `publication` access mode serves no media — every glyph 404s in silence
 *   (2026-09-01, tool_numisdata_epigraphy).
 * - `published`: a diffusion cell — the same-origin relative
 *   `/dedalo/<mediaDir>/…`, deliberately NOT webBase: published data must not
 *   embed the application's origin.
 *
 * With the key unset `webBase` IS `/dedalo/<mediaDir>`, so a same-origin install
 * gets byte-identical output for both.
 */
export type SvgTagAudience = 'served' | 'published';

/**
 * The caller-owned svg tag memo: ONE per read / per diffusion job — never module
 * state (the path depends on the ontology and on a record's `additional_path`
 * value, both editable). `paths`: locator key → media-root-relative path (null =
 * no URL). `loggedOnce`: install-wide failure codes already reported through this
 * memo (`media.not_configured` fails EVERY locator; one line per read/run says
 * it, a line per glyph would bury it).
 */
export interface SvgTagPathMemo {
	readonly paths: Map<string, string | null>;
	readonly loggedOnce: Set<string>;
}

/**
 * May the glyph of the svg RECORD at this address be resolved at all? A caller
 * that publishes on behalf of a principal (diffusion: the run's DIFF-C frontier)
 * passes one; refused → `src=""`, and the record is never read (its
 * `additional_path` shapes the URL). Asked BEFORE the memo: a memo shared with
 * an unhooked reader can never hand a refused address its path.
 */
export type SvgTagReachable = (sectionTipo: string, sectionId: number) => Promise<boolean>;

/**
 * WHO READS + WHO MAY ASK (RCY-063, WC-2026-12-13-svg-glyph-reader-gated): an svg
 * glyph's path is built from the NAMED record's own values, so every render
 * states whose read it is — there is no unasked render.
 *
 * - `served`: the engine's own client; `reader` is the reader's record-read door
 *   (tag_locator_access.ts readerTagLocatorAccess). Refused → `src=""`. The
 *   payloads stay (the served text is the reader's own record's).
 * - `published`: a diffusion cell; `frontier` is the run's DIFF-C frontier —
 *   refused → `src=""` AND the payload of every refused address blanked
 *   (payloadVerdict). `undefined` = a bare env with no run principal, which
 *   diffusion treats as allowed (resolver.ts ComponentFnEnv.targetAllowed).
 */
export type SvgTagGate =
	| { readonly audience: 'served'; readonly reader: TagLocatorAccess }
	| { readonly audience: 'published'; readonly frontier: SvgTagReachable | undefined };

/** A published render with no run principal: diffusion's own posture — every glyph allowed. */
const UNGATED_PUBLICATION: TagLocatorAccess = async () => true;

/** The glyph access a gate answers with (asked before the memo and before any read). */
function glyphAccessOf(gate: SvgTagGate): TagLocatorAccess {
	if (gate.audience === 'served') return gate.reader;
	const frontier = gate.frontier;
	if (frontier === undefined) return UNGATED_PUBLICATION;
	return (identity) => frontier(identity.sectionTipo, identity.sectionId);
}

/** A fresh memo — one per read (emission scratch) or per diffusion run. */
export function createSvgTagPathMemo(): SvgTagPathMemo {
	return { paths: new Map(), loggedOnce: new Set() };
}

/** Bound on one memo's paths (same posture as the per-read record cache). */
const SVG_TAG_MEMO_LIMIT = 8000;

/**
 * Bound on DISTINCT locators one text may send to the GATE and the resolver —
 * the first N in document order, memoised or not, so a text renders the same
 * whatever the memo holds; the rest are never judged (RCZ-075). The DOS-01
 * source cap bounds BYTES (16 KB), not locators: ~200 distinct section_ids fit
 * in it, and a locator whose component declares `additional_path` costs one
 * record read — so a single cell could fan out into hundreds of reads. Real
 * transcripts carry a handful of glyphs; marks past the bound render `src=""`
 * and the text gets ONE warning with the counts (degraded, never silent).
 */
export const SVG_TAG_RESOLUTIONS_PER_TEXT = 64;

/** Codes that fail every locator alike — logged once per memo, not per mark. */
const INSTALL_WIDE_CODES: ReadonlySet<string> = new Set(['media.not_configured']);

/**
 * Parse a mark's locator text (single quotes, PHP form). Null on a parse
 * failure — the caller drops the tag (PHP's null callback → '').
 */
function parseSvgTagLocator(locatorText: string): SvgTagLocator | null {
	try {
		const parsed: unknown = JSON.parse(locatorText.replace(/'/g, '"'));
		return parsed !== null && typeof parsed === 'object' ? (parsed as SvgTagLocator) : null;
	} catch {
		return null; // probe catch: unparseable data IS the answer
	}
}

/** The memo key of a locator, or null when it fails the shape gate. */
function svgTagMemoKey(locator: SvgTagLocator): string | null {
	const identity = tagLocatorIdentity(locator);
	return identity === null
		? null
		: `${identity.componentTipo}|${identity.sectionTipo}|${identity.sectionId}`;
}

/** The base an audience prepends to the shared media-root-relative path. */
function svgTagBase(audience: SvgTagAudience): string {
	return audience === 'served' ? config.media.webBase : `/dedalo/${config.mediaDir}`;
}

/**
 * Resolve ONE distinct locator. A failure (no media root, a refused
 * `additional_path` value, an ontology read error) degrades THIS mark to
 * `src=""` — a list cell or a published row must not fail for one glyph — and
 * is reported through logError with the locator's coordinates (CONVENTIONS §1).
 */
async function resolveOne(
	key: string,
	locator: SvgTagLocator,
	memo: SvgTagPathMemo,
	access: TagLocatorAccess,
): Promise<string | null> {
	try {
		return await resolveTagLocatorMediaPath(locator, access);
	} catch (error) {
		const typed = toDedaloError(error);
		if (INSTALL_WIDE_CODES.has(typed.code)) {
			if (memo.loggedOnce.has(typed.code)) return null;
			memo.loggedOnce.add(typed.code);
		}
		const [componentTipo = '', sectionTipo = '', sectionId = ''] = key.split('|');
		logError(
			new DedaloError(typed.code, {
				message: `svg tag media path unresolved, src="": ${typed.message}`,
				coordinates: {
					...typed.coordinates,
					component_tipo: componentTipo,
					section_tipo: sectionTipo,
					section_id: sectionId,
				},
				cause: error,
			}),
			{ subsystem: 'component_text_area' },
		);
		return null;
	}
}

/**
 * Resolve every distinct svg locator of ONE text into a per-text map, seeded
 * from the shared memo. Rendering reads only this map, so a shared-memo bound
 * can never drop a key mid-text; new paths are written back after, and the
 * shared memo is cleared only BETWEEN texts.
 */
async function resolveTextLocators(
	text: string,
	memo: SvgTagPathMemo,
	access: TagLocatorAccess,
): Promise<Map<string, string | null>> {
	const local = new Map<string, string | null>();
	const fresh = new Map<string, string | null>();
	let overCap = 0;
	let asked = 0;
	for (const [key, locator] of distinctSvgLocators(text)) {
		// The bound comes BEFORE the gate (RCZ-075): a locator past it is never
		// judged — the access probe is a record-scope read, and ~200 distinct
		// locators fit in one capped text.
		if (asked >= SVG_TAG_RESOLUTIONS_PER_TEXT) {
			overCap++;
			local.set(key, null);
			continue;
		}
		asked++;
		local.set(key, await textLocatorPath(key, locator, { memo, fresh, access }));
	}
	reportOverCap(overCap, asked);
	writeBack(memo, fresh);
	return local;
}

/**
 * ONE distinct locator of a text (within the per-text bound): refused → null
 * (never read, never cached); memoised → the memo's path; else resolved once
 * and recorded in `fresh` (written back between texts).
 */
async function textLocatorPath(
	key: string,
	locator: SvgTagLocator,
	text: {
		memo: SvgTagPathMemo;
		fresh: Map<string, string | null>;
		access: TagLocatorAccess;
	},
): Promise<string | null> {
	if (!(await isAllowed(locator, text.access))) return null;
	if (text.memo.paths.has(key)) return text.memo.paths.get(key) ?? null;
	const path = await resolveOne(key, locator, text.memo, text.access);
	text.fresh.set(key, path);
	return path;
}

/** The gate's access over a shape-valid locator (distinctSvgLocators keeps only those). */
async function isAllowed(locator: SvgTagLocator, access: TagLocatorAccess): Promise<boolean> {
	const identity = tagLocatorIdentity(locator);
	return identity !== null && (await access(identity));
}

/** Every distinct, shape-valid svg locator of a text, keyed, in document order. */
function distinctSvgLocators(text: string): Map<string, SvgTagLocator> {
	const found = new Map<string, SvgTagLocator>();
	// Only the marks the render will meet: a mark in an attribute is never
	// rendered (RCY-024), so it never costs a resolution nor a memo slot.
	const marks = dataTextRuns(text).flatMap((run) => scanMarks(run, SVG_SHAPE));
	for (const match of marks) {
		const keyed = keyedSvgLocator(match.payload ?? '');
		if (keyed !== null && !found.has(keyed.key)) found.set(keyed.key, keyed.locator);
	}
	return found;
}

/** A mark payload as a shape-valid locator with its memo key, or null. */
function keyedSvgLocator(payload: string): { key: string; locator: SvgTagLocator } | null {
	const locator = parseSvgTagLocator(payload);
	const key = locator === null ? null : svgTagMemoKey(locator);
	return locator === null || key === null ? null : { key, locator };
}

/** ONE warning per text whose distinct locators exceeded the bound. */
function reportOverCap(overCap: number, asked: number): void {
	if (overCap === 0) return;
	console.warn(
		`[component_text_area] svg tag locators over the per-text bound, src="" for ${overCap} distinct locator(s) (resolved ${asked}, bound ${SVG_TAG_RESOLUTIONS_PER_TEXT})`,
	);
}

/** Write a text's new paths back; the shared memo is cleared only here, BETWEEN texts. */
function writeBack(memo: SvgTagPathMemo, fresh: Map<string, string | null>): void {
	if (memo.paths.size + fresh.size > SVG_TAG_MEMO_LIMIT) memo.paths.clear();
	for (const [key, path] of fresh) memo.paths.set(key, path);
}

/**
 * addTagImgOnTheFly with every svg mark's URL RESOLVED (T0-10): the locator's
 * own media component, full path grammar (`initial_media_path`, the
 * `max_items_folder` bucket, the record's `additional_path`), via the one core
 * resolver. The renderer itself stays synchronous (one regex pass), so this
 * pre-scans the svg marks, resolves each DISTINCT locator once (through the
 * caller's memo), and hands the renderer a synchronous lookup. Every locator is
 * asked of the `gate` FIRST — before the memo, before any read (RCY-063).
 */
export async function renderTagsWithResolvedSvg(
	text: string,
	gate: SvgTagGate,
	memo: SvgTagPathMemo,
	options: Omit<TagRenderOptions, 'svgUrl'> = {},
): Promise<string> {
	const local = await resolveTextLocators(text, memo, glyphAccessOf(gate));
	const base = svgTagBase(gate.audience);
	const frontier = gate.audience === 'published' ? gate.frontier : undefined;
	const withheld =
		frontier === undefined ? undefined : await payloadVerdict(text, options, frontier);
	return addTagImgOnTheFly(text, {
		...options,
		...(withheld === undefined ? {} : { withheldPayload: withheld }),
		svgUrl: (locator) => {
			const key = svgTagMemoKey(locator);
			if (key === null) return null;
			if (!local.has(key)) {
				// The pre-scan and the render use ONE pattern, so every key the
				// render meets was resolved. A miss is a breach — reported, src="".
				logError(
					new DedaloError('internal.invariant', {
						message: 'svg tag rendered with a locator the pre-scan did not resolve',
						coordinates: { key },
					}),
					{ subsystem: 'component_text_area' },
				);
				return null;
			}
			const path = local.get(key) ?? null;
			return path === null ? null : `${base}${path}`;
		},
	});
}

/**
 * THE ADDRESS OF A REFUSED TARGET IS BLANKED (owner, 2026-12-13: "Blank in both"). On
 * the frontier-gated (public) tier a tag whose payload names a record the run may not
 * reach — an svg glyph, a reference with legacy inline data, a person, a note — keeps
 * the tag and renders `data-data=""`, as the v5 references path does. The marks are
 * those the render itself meets (a first pass collects their payloads — one scanner,
 * one precedence, THE SINK'S OWN TRAVERSAL: the data state for HTML, the whole text for
 * MARK mode, RDA-150), every locator in a payload is asked, one refusal withholds it.
 */
function collectAddressPayloads(
	text: string,
	options: Omit<TagRenderOptions, 'svgUrl'>,
): { payloads: Set<string>; optionalPayloads: Set<string> } {
	const payloads = new Set<string>();
	const optionalPayloads = new Set<string>();
	addTagImgOnTheFly(text, {
		...options,
		svgUrl: () => null,
		onAddressPayload: (payload) => payloads.add(payload),
		onOptionalAddressPayload: (payload) => optionalPayloads.add(payload),
	});
	return { payloads, optionalPayloads };
}

async function isPayloadReachable(payload: string, reachable: SvgTagReachable): Promise<boolean> {
	const targets = payloadTargets(payload);
	// FAILS CLOSED: a non-empty payload naming no readable address (unparseable,
	// misshapen) cannot be asked, so it is withheld — never published unasked.
	if (targets === null) return false;
	for (const target of targets) {
		if (!(await reachable(target.sectionTipo, target.sectionId))) return false;
	}
	return true;
}

function isLocatorShapedEntry(entry: unknown): boolean {
	if (typeof entry !== 'object' || entry === null) return false;
	return 'section_tipo' in entry || 'section_id' in entry;
}

/** A payload that does not parse but spells a record address: it cannot be asked (RDA-205). */
function spellsUnreadableAddress(payload: string): boolean {
	return parsedPayload(payload) === undefined && /section_(?:tipo|id)/.test(payload);
}

function optionalLocatorEntries(payload: string): unknown[] {
	const parsed = parsedPayload(payload);
	if (parsed === undefined || typeof parsed !== 'object' || parsed === null) return [];
	const entries = Array.isArray(parsed) ? parsed : [parsed];
	return entries.filter(isLocatorShapedEntry);
}

// SEC7-158: optional payload families (draw/geo/page/index/lang) are inspected when they carry
// locator-shaped entries; one that spells an address and does not parse FAILS CLOSED (RDA-205).
async function shouldWithholdOptionalPayload(
	payload: string,
	withheld: ReadonlySet<string>,
	reachable: SvgTagReachable,
): Promise<boolean> {
	if (withheld.has(payload)) return false;
	if (spellsUnreadableAddress(payload)) return true;
	for (const entry of optionalLocatorEntries(payload)) {
		const target = payloadTarget(entry);
		if (target === null || !(await reachable(target.sectionTipo, target.sectionId))) {
			return true;
		}
	}
	return false;
}

/**
 * Whether a payload is withheld from this text's sink. FAILS CLOSED (RDA-150): a payload
 * the collect pass never met was never judged, so it is withheld, not published.
 */
async function payloadVerdict(
	text: string,
	options: Omit<TagRenderOptions, 'svgUrl'>,
	reachable: SvgTagReachable,
): Promise<(payload: string) => boolean> {
	// No address-family head in the text → no collect pass (every run asks every text).
	if (!ADDRESS_MARK_HEAD.test(text)) return () => true;
	const withheld = new Set<string>();
	const { payloads, optionalPayloads } = collectAddressPayloads(text, options);
	for (const payload of payloads) {
		if (!(await isPayloadReachable(payload, reachable))) withheld.add(payload);
	}
	for (const payload of optionalPayloads) {
		if (await shouldWithholdOptionalPayload(payload, withheld, reachable)) withheld.add(payload);
	}
	return (payload) =>
		withheld.has(payload) || !(payloads.has(payload) || optionalPayloads.has(payload));
}

/**
 * THE ONE DOOR for a text_area value leaving for the PUBLIC tier as TEXT (owner,
 * 2026-12-13: "Yes, every public sink"): the stored text with every address mark
 * whose payload names a refused record — or cannot be asked — rewritten to carry NO
 * data (`-data::data]`); the mark kept, every other byte unchanged. Address marks: svg,
 * reference open AND close, person, note, always; draw, geo, page, index and lang when
 * their payload carries a record address. Same decision as the HTML render
 * (payloadVerdict), so a rendered and a raw sink publish the same addresses.
 */
export async function withholdRefusedTagAddresses(
	text: string,
	reachable: SvgTagReachable,
): Promise<string> {
	if (!ADDRESS_MARK_HEAD.test(text)) return text;
	const withheldPayload = await payloadVerdict(text, { asMarks: true }, reachable);
	return addTagImgOnTheFly(text, { svgUrl: () => null, asMarks: true, withheldPayload });
}

/** An address-family mark head (strict + optional locator-carrying families) — payloadVerdict's cheap pre-check. */
const ADDRESS_MARK_HEAD = /\[\/?(?:svg|reference|person|note|draw|geo|page|index|lang)-/;

/**
 * The record addresses a tag payload names (single-quoted JSON, an object or an
 * array; stored entity-encoded quotes decoded first). '' → none to ask ([]);
 * a payload that does not parse or names an entry without a usable address → null.
 */
function payloadTargets(payload: string): { sectionTipo: string; sectionId: number }[] | null {
	if (payload.trim() === '') return [];
	const parsed = parsedPayload(payload);
	if (parsed === undefined) return null;
	const targets: { sectionTipo: string; sectionId: number }[] = [];
	for (const entry of Array.isArray(parsed) ? parsed : [parsed]) {
		const target = payloadTarget(entry);
		if (target === null) return null;
		targets.push(target);
	}
	return targets;
}

/** The payload as JSON (single quotes and their entities read as `"`), or undefined when unparseable. */
function parsedPayload(payload: string): unknown {
	try {
		return JSON.parse(
			payload
				.replace(/&(?:#0*39|apos);/g, "'")
				.replace(/&(?:#0*34|quot);/g, '"')
				.replace(/'/g, '"'),
		);
	} catch {
		return undefined;
	}
}

/** One parsed locator's target, or null when it is not `{section_tipo: string, section_id: integer}`. */
function payloadTarget(entry: unknown): { sectionTipo: string; sectionId: number } | null {
	const record = entry as { section_tipo?: unknown; section_id?: unknown } | null;
	if (record === null || typeof record !== 'object') return null;
	const sectionId = Number(record.section_id);
	if (typeof record.section_tipo !== 'string' || !Number.isInteger(sectionId)) return null;
	return { sectionTipo: record.section_tipo, sectionId };
}

/** The sprite families whose payload is a record ADDRESS (payloadVerdict). */
function isAddressSprite(kind: string): boolean {
	return kind === 'person' || kind === 'note';
}

export interface TagRenderOptions {
	/**
	 * MARK mode (withholdRefusedTagAddresses): each mark is re-emitted as TEXT, not
	 * HTML — an address mark with its withheld payload emptied, every other one verbatim.
	 */
	asMarks?: boolean;
	/** Each ADDRESS payload the render meets (svg, reference open, person, note) — payloadVerdict's first pass. */
	onAddressPayload?: (payload: string) => void;
	/** Each optional payload that may carry locator-shaped objects (draw, geo, page, index, lang). */
	onOptionalAddressPayload?: (payload: string) => void;
	/** An address payload of a refused target: rendered `data-data=""`, the tag kept. */
	withheldPayload?: (payload: string) => boolean;
	/**
	 * Write `'` as itself in the attributes this renderer builds (ddo option
	 * `attribute_quotes: "raw"`), for a public site that reads `data-data` as text.
	 * Default: encoded. WC-2026-12-06-published-text-area-entities, addendum 2026-12-24.
	 */
	rawSingleQuotes?: boolean;
	/** PHP $options->tag_url default '../component_text_area/tag'. */
	tagUrl?: string;
	/**
	 * svg tag URL lookup — SYNCHRONOUS; the async resolution happens before the
	 * render ({@link renderTagsWithResolvedSvg}, which every svg-rendering caller
	 * goes through). Without one, an svg mark is refused loudly.
	 */
	svgUrl?: (locator: SvgTagLocator) => string | null;
}

/**
 * The default lookup: there is none. A sync renderer cannot resolve a media
 * path (ontology + record reads), and a grammar guess is the second producer
 * T0-10 deleted — so a caller that renders an svg mark without resolving it is
 * a wiring bug, refused loudly instead of emitting a wrong URL.
 */
function unresolvedSvgUrl(): never {
	throw new DedaloError('internal.invariant', {
		message:
			'addTagImgOnTheFly: svg mark rendered without a resolved lookup — use renderTagsWithResolvedSvg',
	});
}

/**
 * escapeHtml for a capture written into an attribute of THIS renderer. Every such
 * attribute is double-quoted, so with `rawSingleQuotes` the `'` may stand for
 * itself: it cannot end the attribute. `& < > "` are always escaped.
 */
function escapeAttr(value: string | undefined, options: TagRenderOptions): string {
	const escaped = escapeHtml(value);
	return options.rawSingleQuotes === true ? escaped.replace(/&#039;/g, "'") : escaped;
}

/** escapeAttr over each capture (an absent group escapes to ''). */
function escapeAll(options: TagRenderOptions, ...values: (string | undefined)[]): string[] {
	return values.map((value) => escapeAttr(value, options));
}

/** An index open/close badge (`slash` '' or '/'). */
function indexImg(
	match: MarkMatch,
	tagUrl: string,
	dataType: string,
	slash: string,
	options: TagRenderOptions,
): string {
	const payload =
		match.payload !== undefined && match.payload !== ''
			? optionalAddressPayload(match.payload, options)
			: match.payload;
	const [e2, e3, e4, e6, e7] = escapeAll(
		options,
		match.type,
		match.state,
		match.id,
		match.label,
		payload,
	);
	const id = `[${slash}${e2}-${e3}-${e4}-${e6}]`;
	return `<img id="${id}" src="${tagUrl}${id}" class="index" data-type="${dataType}" data-tag_id="${e4}" data-state="${e3}" data-label="${e6}" data-data="${e7}">`;
}

/** The payload an address-carrying mark renders: '' when its target is withheld (recorded on the collect pass). */
function addressPayload(payload: string, options: TagRenderOptions): string {
	options.onAddressPayload?.(payload);
	return options.withheldPayload?.(payload) === true ? '' : payload;
}

/** SEC7-158: an optional-locator payload (draw/geo/page/index/lang) — withheld only if locator-shaped and unreachable/malformed. */
function optionalAddressPayload(payload: string, options: TagRenderOptions): string {
	options.onOptionalAddressPayload?.(payload);
	return options.withheldPayload?.(payload) === true ? '' : payload;
}

/** A sprite badge (draw, geo, page, person, note, lang). */
function spriteImg(
	match: MarkMatch,
	tagUrl: string,
	kind: string,
	options: TagRenderOptions,
): string {
	const payload = isAddressSprite(kind)
		? addressPayload(match.payload ?? '', options)
		: match.payload !== undefined && match.payload !== ''
			? optionalAddressPayload(match.payload, options)
			: match.payload;
	const [e2, e3, e4, e6, e7] = escapeAll(
		options,
		match.type,
		match.state,
		match.id,
		match.label,
		payload,
	);
	const id = `[${e2}-${e3}-${e4}-${e6}]`;
	return `<img id="${id}" src="${tagUrl}${id}" class="${kind}" data-type="${kind}" data-tag_id="${e4}" data-state="${e3}" data-label="${e6}" data-data="${e7}">`;
}

/** The sprite families after svg, in PHP's replacement order. */
const SPRITE_FAMILIES: readonly (readonly [MarkShape, string])[] = [
	[DRAW_SHAPE, 'draw'],
	[GEO_SHAPE, 'geo'],
	[PAGE_SHAPE, 'page'],
	[PERSON_SHAPE, 'person'],
	[NOTE_SHAPE, 'note'],
	[LANG_SHAPE, 'lang'],
];

/** One family's rendering of the mark at a position: its end and its HTML, or null (no match there). */
type FamilyAt = (index: MarkIndex, at: number) => { end: number; html: string } | null;

/** A scanner-shape family: the mark at `at`, rendered. */
function shapeAt(shape: MarkShape, render: (match: MarkMatch) => string): FamilyAt {
	return (index, at) => {
		const match = markAt(index, at, shape);
		return match === null ? null : { end: match.end, html: render(match) };
	};
}

/** TC (0 the full tag, 1 the timecode value) — bounded, anchored at the position. */
const TC_AT = /\[TC_([0-9]{1,2}:[0-9]{1,2}:[0-9]{1,2}(\.[0-9]{1,3})?)_TC\]/y;

function tcAt(tagUrl: string, options: TagRenderOptions): FamilyAt {
	return (index, at) => {
		TC_AT.lastIndex = at;
		const tc = TC_AT.exec(index.text);
		if (tc === null) return null;
		const [e1, e2] = escapeAll(options, tc[0], tc[1]);
		return {
			end: at + tc[0].length,
			html: `<img id="${e1}" src="${tagUrl}${e1}" class="tc" data-type="tc" data-tag_id="${e1}" data-state="n" data-label="${e2}" data-data="${e2}">`,
		};
	};
}

/** SVG — the data is a locator with single quotes; on parse failure PHP's callback returned null and the tag is removed. */
function svgImg(
	match: MarkMatch,
	svgUrl: (locator: SvgTagLocator) => string | null,
	options: TagRenderOptions,
): string {
	const payload = match.payload ?? '';
	const locator = parseSvgTagLocator(payload);
	if (locator === null) return '';
	const url = svgUrl(locator);
	// PHP: $data = str_replace('"','\'',$_7) — safe single-quote form.
	const data = addressPayload(payload, options).replace(/"/g, "'");
	const [e2, e3, e4, e6] = escapeAll(options, match.type, match.state, match.id, match.label);
	return `<img id="[${e2}-${e3}-${e4}-${e6}]" src="${escapeHtml(url ?? '')}" class="svg" data-type="svg" data-tag_id="${e4}" data-state="${e3}" data-label="${e6}" data-data="${escapeAttr(data, options)}">`;
}

/** A reference open (its close is a bare `</reference>`). */
function referenceOpen(match: MarkMatch, options: TagRenderOptions): string {
	const payload = addressPayload(match.payload ?? '', options);
	const [e3, e4, e6, e7] = escapeAll(options, match.state, match.id, match.label, payload);
	return `<reference id="reference_${e4}" class="reference" data-type="reference" data-tag_id="${e4}" data-state="${e3}" data-label="${e6}" data-data="${e7}">`;
}

/** Every family in PHP's precedence order: indexIn, indexOut, referenceIn, referenceOut, tc, svg, then the sprites. */
/** MARK mode: the mark as stored, its payload emptied when it is a withheld address (strict or optional locator). */
function resolveMarkPayload(
	payload: string,
	options: TagRenderOptions,
	mode: 'strict' | 'optional',
): string {
	return mode === 'strict'
		? addressPayload(payload, options)
		: optionalAddressPayload(payload, options);
}

function stripMarkPayload(mark: string, payload: string): string {
	const tail = `-data:${payload}:data]`;
	// The grammar ends every data mark so; a mark that does not is dropped, never kept whole.
	return mark.endsWith(tail) ? `${mark.slice(0, -tail.length)}-data::data]` : '';
}

function markText(
	match: MarkMatch,
	options: TagRenderOptions,
	mode: 'strict' | 'optional' | 'none',
): string {
	if (mode === 'none' || match.payload === undefined) return match.mark;
	if (mode === 'optional' && match.payload === '') return match.mark;
	const resolved = resolveMarkPayload(match.payload, options, mode);
	if (resolved === match.payload) return match.mark;
	return stripMarkPayload(match.mark, match.payload);
}

/** MARK mode's families: the same shapes in the same precedence, re-emitted as text. */
function markFamilies(options: TagRenderOptions): FamilyAt[] {
	const optional = (shape: MarkShape) =>
		shapeAt(shape, (match) => markText(match, options, 'optional'));
	const address = (shape: MarkShape) =>
		shapeAt(shape, (match) => markText(match, options, 'strict'));
	return [
		optional(INDEX_IN_SHAPE),
		optional(INDEX_OUT_SHAPE),
		address(REFERENCE_IN_SHAPE),
		address(REFERENCE_OUT_SHAPE),
		(index, at) => {
			TC_AT.lastIndex = at;
			const tc = TC_AT.exec(index.text);
			return tc === null ? null : { end: at + tc[0].length, html: tc[0] };
		},
		address(SVG_SHAPE),
		...SPRITE_FAMILIES.map(([shape, kind]) =>
			isAddressSprite(kind) ? address(shape) : optional(shape),
		),
	];
}

function tagFamilies(options: TagRenderOptions): FamilyAt[] {
	if (options.asMarks === true) return markFamilies(options);
	const tagUrl = `${options.tagUrl ?? '../component_text_area/tag'}/?id=`;
	const svgUrl = options.svgUrl ?? unresolvedSvgUrl;
	return [
		shapeAt(INDEX_IN_SHAPE, (match) => indexImg(match, tagUrl, 'indexIn', '', options)),
		shapeAt(INDEX_OUT_SHAPE, (match) => indexImg(match, tagUrl, 'indexOut', '/', options)),
		shapeAt(REFERENCE_IN_SHAPE, (match) => referenceOpen(match, options)),
		shapeAt(REFERENCE_OUT_SHAPE, () => '</reference>'),
		tcAt(tagUrl, options),
		shapeAt(SVG_SHAPE, (match) => svgImg(match, svgUrl, options)),
		...SPRITE_FAMILIES.map(([shape, kind]) =>
			shapeAt(shape, (match) => spriteImg(match, tagUrl, kind, options)),
		),
	];
}

/** The first family (in precedence order) whose mark starts at `at`. */
function firstFamilyAt(
	families: readonly FamilyAt[],
	index: MarkIndex,
	at: number,
): { end: number; html: string } | null {
	for (const family of families) {
		const hit = family(index, at);
		if (hit !== null) return hit;
	}
	return null;
}

/**
 * TR::add_tag_img_on_the_fly (shared/class.TR.php :254-437) — Dédalo text tags
 * to `<img>`/`<reference>` HTML, all attribute captures escaped (SEC-028).
 * The families are tr_marks.ts shapes of the linear scanner (RCD-02b), tried in
 * PHP's precedence order: indexIn, indexOut, referenceIn, referenceOut, tc, svg,
 * draw, geo, page, person, note, lang.
 *
 * ONE PASS OVER THE ORIGINAL TEXT (RCX-041): at each `[` every family is tried
 * in that order, the first match is replaced, and the scan resumes after it.
 * The PHP body ran one replace pass per family over the previous pass's OUTPUT,
 * so a later family's head hidden in an earlier family's payload matched INSIDE
 * the `data-data` attribute that pass had built and cut across its quotes — an
 * attribute (`onload=…`) the save sanitizer never saw, since bracket marks are
 * text. No family here ever reads markup another produced.
 *
 * ONLY IN THE DATA STATE (RCY-024, WC-2026-12-13-tag-marks-data-state-only): a
 * mark is rendered only where the stored HTML holds TEXT ({@link mapDataText} —
 * Bun's HTML5 tokenizer). A mark inside a tag, an attribute value (`alt="[geo-…]"`),
 * a comment or a raw-text body stays literal: rendered there, the template's own
 * `"` closed the host attribute and the label became an attribute of the
 * editor's element (`onerror=…`), in the list read and on the public site.
 * MARK mode (`asMarks`) still walks the WHOLE text: it re-emits marks as text and
 * blanks withheld payloads, so reaching an attribute's mark there only withholds more.
 */
export function addTagImgOnTheFly(text: string, options: TagRenderOptions = {}): string {
	if (text.indexOf('[') === -1) return text;
	const families = tagFamilies(options);
	if (options.asMarks === true) return renderMarks(text, families);
	return mapDataText(text, (segment) => renderMarks(segment, families));
}

/** The one-pass family scan over ONE run of text (every `[` tried, first family wins). */
function renderMarks(text: string, families: readonly FamilyAt[]): string {
	let at = text.indexOf('[');
	if (at === -1) return text;
	const index = createMarkIndex(text);
	const parts: string[] = [];
	let kept = 0;
	while (at !== -1) {
		const hit = firstFamilyAt(families, index, at);
		if (hit === null) {
			at = text.indexOf('[', at + 1);
			continue;
		}
		parts.push(text.slice(kept, at), hit.html);
		kept = hit.end;
		at = text.indexOf('[', hit.end);
	}
	parts.push(text.slice(kept));
	return parts.join('');
}

/**
 * Elements whose body the tokenizer reads as RAW TEXT / RCDATA, never as data
 * (HTML §13.2.5): a mark inside one is not rendered. An unterminated one keeps
 * the rest of the text out — as the browser does.
 */
const RAW_TEXT_ELEMENTS =
	'script, style, textarea, title, xmp, iframe, noembed, noframes, noscript, plaintext';

/** Foreign-content roots: from one, the rest of the text is withheld (not modelled). */
const FOREIGN_ROOTS = 'svg, math';

/**
 * `render` over every DATA-STATE text node of `html` — the tokenizer's text, as
 * stored (entities not decoded); tags, attribute values, comments and raw-text
 * bodies pass through byte for byte. Without a `<` the whole string is text.
 * ONE door for every mark renderer that writes HTML into stored HTML (RCY-024).
 *
 * LINEAR (G1-R6-security-core-1): the rewriter searches its open elements for
 * every end tag, so one stored value of unclosed elements and stray end tags
 * held the process at every read. A value past REWRITER_MARKUP_LIMIT is read in
 * chunks cut at data-state offsets; a chunk the tokenizer does not end in that
 * state (never seen) withholds the marks of the whole value.
 */
export function mapDataText(html: string, render: (text: string) => string): string {
	if (!html.includes('<')) return render(html);
	return exceedsMarkupLimit(html)
		? mapChunks(html, dataStateChunks(html), render)
		: mapChunk(html, '', render).output;
}

/** {@link mapDataText} over a long value, cut into `chunks`. */
function mapChunks(html: string, chunks: string[], render: (text: string) => string): string {
	const mapped: string[] = [];
	for (const [i, chunk] of chunks.entries()) {
		// the last chunk may end anywhere, as the whole value may
		const probe = i < chunks.length - 1 ? `<!--${crypto.randomUUID()}-->` : '';
		// the decoder drops a leading byte-order mark: right for the value's own
		// first byte, wrong for a later chunk's, which is therefore never first
		const guard = i > 0 ? '<!---->' : '';
		const { output, end } = mapChunk(guard + chunk, probe, render);
		mapped.push(output.slice(guard.length));
		if (end === 'open') return html;
		if (end === 'withheld') return [...mapped, ...chunks.slice(i + 1)].join('');
	}
	return mapped.join('');
}

/** How a chunk ended: in the data state, with something open, or past a foreign root (all after it is withheld). */
type ChunkEnd = 'data' | 'open' | 'withheld';

/**
 * {@link mapDataText} over one chunk that starts in the data state. `probe` is a
 * nonce comment appended to it, read as that comment only in the data state; ''
 * asks nothing.
 */
function mapChunk(
	html: string,
	probe: string,
	render: (text: string) => string,
): { output: string; end: ChunkEnd } {
	let rawDepth = 0;
	let foreign = false;
	let pending = '';
	let ended = probe === '';
	const output = new HTMLRewriter()
		.on(FOREIGN_ROOTS, {
			element() {
				// From here to the end NOTHING is data: inside foreign content the
				// raw-text names are ordinary elements, CDATA is text, and an HTML end
				// tag can leave it implicitly — which the rewriter does not always
				// track (`<b><svg></b>`). Withholds more, never less (client twin too).
				foreign = true;
			},
		})
		.on(RAW_TEXT_ELEMENTS, {
			element(element) {
				if (foreign) return;
				rawDepth++;
				// An element the rewriter says has no content (a raw-text name inside
				// foreign content) has no end tag — onEndTag would throw "No end tag"
				// and fail the read; the body never closes, the rest stays withheld.
				// (HTML `<style/>` still opens raw text: the `/` is ignored.)
				if (element.canHaveContent) {
					element.onEndTag(() => {
						rawDepth--;
					});
				}
			},
		})
		.onDocument({
			comments(comment) {
				if (`<!--${comment.text}-->` !== probe) return;
				ended = true;
				comment.remove();
			},
			text(chunk) {
				if (foreign || rawDepth > 0) return;
				// A text node may arrive in several chunks: gather it whole (a mark
				// must never be cut at a chunk edge), emit it once, at its last chunk.
				pending += chunk.text;
				if (!chunk.lastInTextNode) {
					chunk.remove();
					return;
				}
				const whole = pending;
				pending = '';
				chunk.replace(render(whole), { html: true });
			},
		})
		.transform(html + probe);
	// foreign content may have read the probe as text
	if (foreign) return { output: output.replace(probe, ''), end: 'withheld' };
	return { output, end: ended ? 'data' : 'open' };
}

/** The data-state text runs of `html` (mapDataText's), in document order. */
export function dataTextRuns(html: string): string[] {
	const runs: string[] = [];
	mapDataText(html, (text) => {
		runs.push(text);
		return text;
	});
	return runs;
}

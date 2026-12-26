/**
 * MEDIA family emit hook (audit S2-24) — the emit-time particularity of the
 * five media models (component_image / av / 3d / pdf / svg, declared as
 * `emitHook: 'media'` on their descriptors and dispatched by
 * components/emit_hooks.ts).
 *
 * Extracted VERBATIM from section/read.ts emitDdoData's media branch — the
 * media subsystem is the family's home (concepts/media.ts contract + this
 * engine dir), so the per-model emit behavior lives here instead of the shared
 * read pipeline (the descriptor doctrine: a model has a single place).
 *
 * Behavior (all PHP-pinned, see the inline notes):
 * - LIST mode ships the files_info projection (list qualities only);
 *   EDIT/viewer modes ship the stored media items (full files_info inside,
 *   what the quality selector iterates) plus the per-model envelope fields.
 * - component_av re-derives files_info from disk on every read (PHP scans —
 *   the stored copy is a cache that misses freshly transcoded qualities).
 * - component_image carries external_source (every mode) + base_svg_url
 *   (non-list) — without base_svg_url the edit view can't build its SVG
 *   envelope and falls back to the placeholder.
 * - component_av/3d carry posterframe_url in every mode; av edit adds the
 *   subtitles descriptor for the player's <track>.
 */

import { config as cfg } from '../../config/config.ts';
import type { ComponentEmitHook, EmitHookContext } from '../components/emit_hooks.ts';
import { mediaTypeOf } from '../concepts/media.ts';
import type { MatrixRecord } from '../db/matrix.ts';
import { isDedaloError, logError } from '../errors/index.ts';
import { getTranslatableByTipo } from '../ontology/resolver.ts';
import { buildDataItem } from '../resolve/component_data.ts';
import { ddoIsAuthorized } from '../security/permissions.ts';
import { currentPrincipal } from '../security/request_context.ts';
import { scanFilesInfoAsync } from './files_info.ts';
import { resolveMediaPathOptions } from './ontology_path.ts';
import { fileVersionTokenAsync } from './url_version.ts';

export const mediaEmitHook: ComponentEmitHook = {
	async emitItem(context: EmitHookContext): Promise<void> {
		const { ddo, record, row, model, ddoMode, callerTipo, emission } = context;
		const { getMediaListValue } = await import('../resolve/media_list_value.ts');
		const { readComponentItems } = await import('../resolve/component_data.ts');
		const storedItems = readComponentItems(record, ddo.tipo, model);
		let effectiveItems: unknown[] | null =
			model === 'component_av' ? await freshAvItems(context, storedItems) : storedItems;
		// THE VIEW LANGUAGE'S ITEMS FIRST (WC-2026-12-06-translatable-media-lanes):
		// a translatable media key holds one item per language, and the client
		// shows and edits entries[0] (component_image / vector_editor) — so the
		// item of the language being viewed leads; nothing is withheld.
		effectiveItems = viewLanguageFirst(effectiveItems, context.ddoLang);
		const mediaEntries =
			ddoMode === 'list' ? getMediaListValue(model, effectiveItems) : effectiveItems;
		const item = buildDataItem(
			ddo.tipo,
			row.section_tipo,
			row.section_id,
			ddoMode,
			'lg-nolan',
			mediaEntries,
		);
		// IMAGE items always carry external_source (PHP component_image_json
		// → media_common::get_external_source): when properties.external_source
		// names an IRI component, its stored value on THIS record — an item
		// with non-empty dataframe AND iri — overrides the media URL; null
		// otherwise (the overwhelmingly common case).
		if (model === 'component_image') {
			item.external_source = await resolveExternalSource(record, ddo.tipo);
			// base_svg_url: the edit/viewer SVG envelope URL (PHP
			// get_base_svg_url(test_file=true)). null when no envelope on disk.
			if (ddoMode !== 'list') {
				const lang = await envelopeLang(ddo.tipo, effectiveItems);
				item.base_svg_url = await softly(null, () =>
					resolveImageBaseSvgUrl(ddo.tipo, row.section_tipo, Number(row.section_id), record, lang),
				);
			}
		}
		// AV/3D: posterframe_url (+ AV edit subtitles) — see emitPosterframe
		if (model === 'component_av' || model === 'component_3d') {
			const hasMedia = Array.isArray(storedItems) && storedItems.length > 0;
			// The posterframe of the lang the client edits (RCZ-138 review): a translatable
			// av/3d's posterframe doors write `<id>_<lang>` (media_action_context
			// mediaToolLang), so the read names the same file — the lead item's lang,
			// exactly as base_svg_url does for an image (envelopeLang).
			const posterLang = await envelopeLang(ddo.tipo, effectiveItems);
			item.posterframe_url = hasMedia
				? await softly(null, () => posterframeUrl(context, posterLang))
				: null;
			if (hasMedia && model === 'component_av' && ddoMode === 'edit') {
				const subtitles = await softly(null, () => avSubtitles(context));
				if (subtitles !== null) item.subtitles = subtitles;
			}
		}
		item.row_section_id = row.section_id;
		item.parent_tipo = callerTipo;
		emission.items.push(item);
	},
};

/**
 * component_av: its quality derivatives (e.g. '404', 'audio') are built by an ASYNC
 * transcode job that completes AFTER process_uploaded_file persisted files_info — so the
 * stored copy only ever carries 'original'. PHP re-derives files_info by scanning the disk
 * on EVERY read (the stored copy is a cache, not authoritative); mirror that for av so the
 * freshly transcoded qualities show up on the next read. Without this the client defaults
 * to quality '404', can't find it in the stale files_info, and shows an empty player even
 * though the video is on disk. (Image/pdf/svg/3d build derivatives synchronously, so their
 * stored cache is already complete.)
 */
async function freshAvItems(
	context: EmitHookContext,
	storedItems: unknown[] | null,
): Promise<unknown[] | null> {
	const avSpec = mediaTypeOf('component_av');
	if (avSpec === null || !Array.isArray(storedItems) || storedItems.length === 0) {
		return storedItems;
	}
	const { ddo, record, row } = context;
	// FAIL SOFT FOR THE RECORD (RCZ-124): the record-scoped options read the record's own
	// additional_path / image_id sibling values, which a save may have stored outside the
	// path law; then every item keeps its stored files_info.
	const avPathOpts = await softly(null, () =>
		resolveMediaPathOptions(ddo.tipo, row.section_tipo, Number(row.section_id), { record }),
	);
	if (avPathOpts === null) return storedItems;
	const identity = {
		componentTipo: ddo.tipo,
		sectionTipo: row.section_tipo,
		sectionId: Number(row.section_id),
	};
	// SEC7-133: async scan, restricted to listQualities in list mode (avoids sync event-loop stall).
	const onlyQualities = context.ddoMode === 'list' ? avSpec.listQualities : undefined;
	return Promise.all(
		storedItems.map(async (raw) => {
			const it = raw as Record<string, unknown>;
			// FAIL SOFT PER ITEM (RCY-068): a stored item whose lang or normalized name is
			// outside the path grammar makes the path builder throw. A read never throws for it:
			// that item keeps its STORED files_info, the line is logged, every other item and
			// every other component still emit.
			try {
				const filesInfo = await scanFilesInfoAsync(
					avSpec,
					{ ...identity, lang: (it.lang as string | null) ?? null },
					avPathOpts,
					{ originalNormalizedName: (it.original_normalized_name as string | undefined) ?? null },
					false,
					onlyQualities,
				);
				return { ...it, files_info: filesInfo };
			} catch (error) {
				if (!isDedaloError(error)) throw error;
				logError(error, { subsystem: 'media' });
				return { ...it, files_info: Array.isArray(it.files_info) ? it.files_info : [] };
			}
		}),
	);
}

/**
 * ONE READ NEVER FAILS FOR ONE RECORD'S MEDIA PATH (RCZ-124, the RCY-068 class at the
 * record): every path the emit builds is resolved from the record's own values
 * (additional_path / image_id siblings, item lang/name), any of which may have been
 * stored outside the path law. A typed refusal is logged and the field falls back
 * (`fallback`: null URL, stored files_info); the row, the list page and every other
 * component still emit — and the edit view stays open so the value can be repaired.
 * Any other error (untyped = a bug; a non-media code = an ontology fault) still throws.
 */
async function softly<T, F>(fallback: F, build: () => Promise<T>): Promise<T | F> {
	try {
		return await build();
	} catch (error) {
		// Only a RECORD VALUE's refusal (media.*) falls soft; an ontology misconfiguration
		// (ontology.invalid_node: e.g. a translatable image declaring image_id) stays loud.
		if (!isDedaloError(error) || !error.code.startsWith('media.')) throw error;
		logError(error, { subsystem: 'media' });
		return fallback;
	}
}

/**
 * The items of `lang` first, every other item after in its stored order (a
 * stable partition). Untouched for a lang-less view (lg-nolan: a
 * non-translatable key) and for a non-array value.
 */
export function viewLanguageFirst(items: unknown[] | null, lang: string): unknown[] | null {
	if (!Array.isArray(items) || lang === '' || lang === 'lg-nolan') return items;
	const isOwn = (item: unknown): boolean =>
		item !== null && typeof item === 'object' && (item as { lang?: unknown }).lang === lang;
	return [...items.filter(isOwn), ...items.filter((item) => !isOwn(item))];
}

/**
 * AV and 3D items carry posterframe_url in EVERY mode (the client shows a
 * poster thumbnail without an extra request — the 3D snapshot / video
 * still); AV also carries, in EDIT mode, the subtitles descriptor for the
 * player's <track> (PHP component_av_json.php:167-190 /
 * component_3d_json.php:108-114). posterframe_url is null when the
 * component holds no media yet (PHP empty($value) → null).
 */
async function posterframeUrl(
	context: EmitHookContext,
	lang: string | null,
): Promise<string | null> {
	const { ddo, row, model } = context;
	const spec = mediaTypeOf(model);
	// av/3d always have a media spec; null kept as the type guard
	if (spec === null) return null;
	const { posterframeLocation } = await import('./path.ts');
	const pathOpts = await resolveMediaPathOptions(
		ddo.tipo,
		row.section_tipo,
		Number(row.section_id),
		{ record: context.record },
	);
	// ONE GRAMMAR (path.ts posterframeLocation). This used to be an inline
	// template string — a third copy of the posterframe path beside the two
	// in tools/posterframe.ts — and it silently ignored
	// `additionalPathOverride`, so on an install that uses that ontology
	// property the URL would point at a bucket the writer never wrote to.
	const location = posterframeLocation(spec, { ...mediaIdentity(context), lang }, pathOpts);
	// AND IT IS EXISTENCE-CHECKED, exactly like its sibling `base_svg_url`.
	// The URL was emitted by grammar alone, so every record without a
	// posterframe handed the client a link that 404s — a duplicated record
	// (the posterframe is not copied) or any fresh av. The client's fallback
	// chain (thumb → posterframe → placeholder) can only work if this field
	// is null when there is no file.
	// `?dv=<mtime ms>-<size>` versions the URL by the FILE, not the render
	// (url_version.ts, WC-2026-10-29-posterframe-url-version); any stat error
	// is "no file", never a failed read.
	const version = location && (await fileVersionTokenAsync(location.absolutePath));
	return version ? `${cfg.media.webBase}${location.relativePath}?dv=${version}` : null;
}

/** AV edit: the subtitles descriptor for the player's <track>. */
async function avSubtitles(context: EmitHookContext): Promise<Record<string, unknown>> {
	const { subtitlesUrl } = await import('./path.ts');
	const { getLangNameFromCode, getAlpha2FromCode } = await import('../resolve/lang_names.ts');
	const { currentDataLang } = await import('../resolve/request_lang.ts');
	const dataLang = currentDataLang();
	return {
		// Shared grammar (path.ts subtitlesUrl) — the same builder
		// tool_transcription build_subtitles_file writes with.
		subtitles_url: subtitlesUrl(mediaIdentity(context), dataLang),
		lang_name: await getLangNameFromCode(dataLang),
		lang: getAlpha2FromCode(dataLang),
	};
}

function mediaIdentity({ ddo, row }: EmitHookContext) {
	return {
		componentTipo: ddo.tipo,
		sectionTipo: row.section_tipo,
		sectionId: Number(row.section_id),
		lang: null,
	};
}

/**
 * PHP media_common::get_external_source — the image component's
 * properties.external_source names an IRI component whose stored value on
 * the SAME record (an item with non-empty dataframe AND a non-empty iri)
 * overrides the media URL. Null in every other case (PHP empty() rules:
 * a bare object counts as non-empty; an empty array does not).
 */
async function resolveExternalSource(
	record: MatrixRecord,
	imageTipo: string,
): Promise<string | null> {
	const { getNode } = await import('../ontology/resolver.ts');
	const properties = (await getNode(imageTipo))?.properties as {
		external_source?: unknown;
	} | null;
	const iriTipo =
		typeof properties?.external_source === 'string' ? properties.external_source : null;
	if (iriTipo === null) return null;
	// SEC7-091: gate reading properties.external_source on column grant.
	const principal = currentPrincipal();
	if (principal !== undefined) {
		if (!(await ddoIsAuthorized(principal, record.section_tipo, iriTipo))) return null;
	}
	const { readComponentItems } = await import('../resolve/component_data.ts');
	const first = readComponentItems(record, iriTipo, 'component_iri')?.[0] as
		| { dataframe?: unknown; iri?: unknown }
		| undefined;
	const dataframe = first?.dataframe;
	const dataframeNonEmpty =
		dataframe !== undefined &&
		dataframe !== null &&
		dataframe !== false &&
		dataframe !== '' &&
		!(Array.isArray(dataframe) && dataframe.length === 0);
	if (dataframeNonEmpty && typeof first?.iri === 'string' && first.iri !== '') {
		return first.iri;
	}
	return null;
}

/**
 * The external address an image PUBLISHES in place of a file URL, or null. Only http(s):
 * the value becomes an image address on a public page.
 */
export async function externalImageAddress(
	record: MatrixRecord,
	imageTipo: string,
): Promise<string | null> {
	const address = await resolveExternalSource(record, imageTipo);
	return address !== null && /^https?:\/\//i.test(address) ? address : null;
}

/**
 * The language of the envelope the edit view gets
 * (WC-2026-12-06-translatable-image-svg-envelope): for a TRANSLATABLE image, the
 * own language of the item the client edits — entries[0], the view language's
 * item (viewLanguageFirst) — exactly the identity every envelope writer names the
 * file by (prepareSvgEnvelopesForKeys, createDefaultSvgFile, repair, duplicate);
 * an untagged item's is null (its files carry no language). A non-translatable
 * image's envelope is the lang-less one.
 */
export async function envelopeLang(
	componentTipo: string,
	items: unknown[] | null,
): Promise<string | null> {
	if (!(await getTranslatableByTipo(componentTipo))) return null;
	const lead = Array.isArray(items) ? (items[0] as { lang?: unknown } | null) : null;
	return typeof lead?.lang === 'string' && lead.lang !== '' ? lead.lang : null;
}

/**
 * The image's SVG-envelope URL for the edit/viewer (PHP component_image
 * get_base_svg_url(test_file=true)): the URL when the envelope file of `lang`
 * (envelopeLang) exists on disk, else null (the client then shows the
 * placeholder) — never another language's envelope, nor the lang-less one, in its
 * place. Media not configured (no MEDIA_PATH) → null, never throws.
 */
async function resolveImageBaseSvgUrl(
	componentTipo: string,
	sectionTipo: string,
	sectionId: number,
	record: MatrixRecord,
	lang: string | null,
): Promise<string | null> {
	// a configuration error is LOUD, never the "no envelope" null the catch below answers
	const { assertImageIdNotTranslatable } = await import('./image_id_siblings.ts');
	await assertImageIdNotTranslatable(componentTipo);
	try {
		const spec = mediaTypeOf('component_image');
		if (spec === null) return null;
		const { baseSvgUrl } = await import('./svg_overlay.ts');
		// Record-scoped from the row in hand (no extra read): an image naming its files
		// by `properties.image_id` keeps its envelope at `<stem>.svg` (T1-10).
		const pathOpts = await resolveMediaPathOptions(componentTipo, sectionTipo, sectionId, {
			record,
		});
		return baseSvgUrl(spec, { componentTipo, sectionTipo, sectionId, lang }, pathOpts);
	} catch {
		return null;
	}
}

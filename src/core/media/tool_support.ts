/**
 * MEDIA TOOL SUPPORT — resolve a media component's spec + identity + path options
 * from a tool request's options, and read its stored media items from the matrix.
 * Shared by the media tool handlers (tool_media_versions / tool_image_rotation /
 * tool_pdf_extractor / tool_posterframe).
 */

import { config } from '../../config/config.ts';
import { isMediaModel, type MediaTypeSpec, mediaTypeOf } from '../concepts/media.ts';
import { readMatrixRecord } from '../db/matrix.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { DATA_NOLAN } from '../ontology/ontology_tipos.ts';
import {
	getMatrixTableFromTipo,
	getModelByTipo,
	getTranslatableByTipo,
	tipoInSectionContainment,
} from '../ontology/resolver.ts';
import { currentDataLang } from '../resolve/request_lang.ts';
import { resolveMediaPathOptions } from './ontology_path.ts';
import {
	type MediaIdentity,
	type MediaPathOptions,
	mediaItemOfLang,
	withCurrentOriginal,
} from './path.ts';

/** The resolved context a media tool handler operates on. */
export interface MediaToolContext {
	spec: MediaTypeSpec;
	identity: MediaIdentity;
	pathOpts: MediaPathOptions;
	/** The stored media items for this component (files_info carriers), or []. */
	items: Record<string, unknown>[];
}

/** Options shape common to media tools. */
export interface MediaToolOptions {
	tipo?: unknown;
	component_tipo?: unknown;
	section_tipo?: unknown;
	section_id?: unknown;
	lang?: unknown;
}

/**
 * Read a component's stored media items (the files_info / original_* carriers)
 * for one record, or [] when the section has no matrix table or the key is unset.
 *
 * Split out of resolveMediaToolContext because the async paths need it on its
 * own: an AV transcode finishes long after the request that started it, so its
 * write-back must RE-READ the items at completion time instead of closing over
 * the stale snapshot the request held.
 */
export async function readStoredMediaItems(
	sectionTipo: string,
	sectionId: number,
	componentTipo: string,
): Promise<Record<string, unknown>[]> {
	return storedMediaItemsOf(await readStoredMediaColumn(sectionTipo, sectionId), componentTipo);
}

/** `pathOpts` stating the current original of the item STORED for this identity (RDA-081). */
export async function withStoredOriginal(
	pathOpts: MediaPathOptions,
	identity: MediaIdentity,
): Promise<MediaPathOptions> {
	const { sectionTipo, sectionId, componentTipo, lang } = identity;
	const items = await readStoredMediaItems(sectionTipo, Number(sectionId), componentTipo);
	return withCurrentOriginal(pathOpts, mediaItemOfLang(items, lang ?? null));
}

/**
 * One record's WHOLE `media` column (every media component's stored items),
 * in one read — for a caller that asks about several components of the same
 * record (tool_export's media ZIP: an image, a pdf and an av column of one row
 * are three candidates of ONE record). Empty when the record or table is absent.
 */
export async function readStoredMediaColumn(
	sectionTipo: string,
	sectionId: number,
): Promise<Record<string, unknown>> {
	const table = await getMatrixTableFromTipo(sectionTipo);
	if (table === null) return {};
	const record = await readMatrixRecord(table, sectionTipo, sectionId);
	const mediaColumn = record?.columns.media;
	return mediaColumn !== null && typeof mediaColumn === 'object' && !Array.isArray(mediaColumn)
		? (mediaColumn as Record<string, unknown>)
		: {};
}

/** One component's stored items out of a record's media column (readStoredMediaColumn). */
export function storedMediaItemsOf(
	mediaColumn: Record<string, unknown>,
	componentTipo: string,
): Record<string, unknown>[] {
	const raw = mediaColumn[componentTipo];
	return Array.isArray(raw) ? (raw as Record<string, unknown>[]) : [];
}

/**
 * THE media containment law (RCX-003): a media context's component must be a
 * node OF the record's section (virtual-aware — tipoInSectionContainment). A
 * rule-granted section (dd655 presets, dd1324 tools: RULE_EDIT for any tipo on
 * the caller's own record) otherwise carried any media tipo, and its media tree
 * was written with no grant on that component. The two media context builders —
 * the tool one below and the component-API one (media_action_context.ts) — call
 * this one function, and each is pinned by its own refusal leg (through the real
 * door) in test/unit/media_bind_extension_native.test.ts §D.
 */
export async function assertMediaComponentOfSection(
	componentTipo: string,
	sectionTipo: string,
): Promise<void> {
	if (!(await tipoInSectionContainment(componentTipo, sectionTipo))) {
		throw new DedaloError('request.invalid_tipo', {
			message: `media: component ${componentTipo} is not a component of section ${sectionTipo}`,
			coordinates: { tipo: componentTipo, section_tipo: sectionTipo },
		});
	}
}

/**
 * THE ONE LANG RULE of a media tool request (RCY-062/064). The ONTOLOGY decides
 * whether the media has a language, never the payload:
 *   - non-translatable → null, whatever the caller sends. The client sends its
 *     component's `lang`, which for such a component is `lg-nolan`; taking it built
 *     `<id>_lg-nolan.pdf`, a name nothing writes (the PDF extractor failed on the
 *     shipped rsc37), and an MCP caller could store a master under it.
 *   - translatable → the caller's lang only when it is one of this install's project
 *     languages (DEDALO_PROJECTS_DEFAULT_LANGS); absent or `lg-nolan` (the client's
 *     neutral token) → the request's data lang; anything else is refused, loudly —
 *     never a file under a language nobody reads.
 * currentDataLang(), NOT config.menu.dataLang: the tools operate on the media of the
 * record the OPERATOR is looking at. Reading the install default made every user whose
 * data lang differs from it scan — and, since sync_files may MINT an item, write — the
 * wrong language's media. It falls back to the config default outside a request scope.
 */
/** No lang asked for: absent, null, or the no-lang marker. */
function isUnsetLang(requested: unknown): boolean {
	return requested === undefined || requested === null || requested === DATA_NOLAN;
}

export function mediaToolLang(translatable: boolean, requested: unknown): string | null {
	if (!translatable) return null;
	if (isUnsetLang(requested)) return currentDataLang();
	if (typeof requested === 'string' && config.menu.projectsDefaultLangs.includes(requested)) {
		return requested;
	}
	throw new DedaloError('request.invalid_options', {
		message: `media tool: lang ${JSON.stringify(String(requested))} is not one of this installation's project languages (${config.menu.projectsDefaultLangs.join(', ')})`,
	});
}

/**
 * Resolve the media context for a tool request. Throws on a non-media component
 * or a missing target. `lang` follows mediaToolLang (the ontology decides, never the
 * payload).
 */
export async function resolveMediaToolContext(
	options: MediaToolOptions,
): Promise<MediaToolContext> {
	const componentTipo = String(options.tipo ?? options.component_tipo ?? '');
	const sectionTipo = String(options.section_tipo ?? '');
	const sectionId = Number(options.section_id);
	if (
		componentTipo === '' ||
		sectionTipo === '' ||
		!Number.isInteger(sectionId) ||
		sectionId <= 0
	) {
		throw new DedaloError('request.invalid_source', {
			message: 'media tool: tipo, section_tipo and a positive section_id are required',
			coordinates: { component_tipo: componentTipo, section_tipo: sectionTipo },
		});
	}
	const model = await getModelByTipo(componentTipo);
	if (model === null || !isMediaModel(model)) {
		throw new DedaloError('request.invalid_model', {
			message: `media tool: '${componentTipo}' is not a media component`,
			coordinates: { component_tipo: componentTipo, model: String(model) },
		});
	}
	await assertMediaComponentOfSection(componentTipo, sectionTipo);
	const spec = mediaTypeOf(model);
	if (spec === null) {
		// unreachable after the isMediaModel gate above — fail loud, not silently
		throw new Error(`media tool: no media spec registered for model '${model}'`);
	}
	const lang = mediaToolLang(await getTranslatableByTipo(componentTipo), options.lang);
	const identity: MediaIdentity = { componentTipo, sectionTipo, sectionId, lang };
	// RECORD-SCOPED: `additional_path`'s bucket and an image's `image_id` file stem
	// are this record's sibling values, so every media tool (and the ingest it
	// feeds) addresses the files PHP wrote (T1-10).
	const pathOpts = await resolveMediaPathOptions(componentTipo, sectionTipo, sectionId);

	// Read the stored media items (for files_info / external_source).
	const items = await readStoredMediaItems(sectionTipo, sectionId, componentTipo);
	return {
		spec,
		identity,
		pathOpts: withCurrentOriginal(pathOpts, mediaItemOfLang(items, lang)),
		items,
	};
}

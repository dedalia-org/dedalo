/**
 * Shared media-action helpers for the dd_component_av_api / dd_component_3d_api
 * handler classes (WS-C S2-25 extraction — moved VERBATIM from api/dispatch.ts).
 */

import type { Rqo } from '../../concepts/rqo.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import { reportDegraded } from '../../errors/swallow.ts';
import type { MediaContext } from '../../media/tools/posterframe.ts';
import { authorizeRecordAccess, type RecordGrant } from '../../security/write_door.ts';
import { type ApiRequestContext, requirePrincipal } from '../handler_context.ts';

/**
 * The media-action refusal — a THROW, never a body (ERRORS_SPEC §4: only the
 * converter writes a failure body), typed `never` so a call site cannot forget
 * to relay it. `media.action_failed` is the operation-failed code; the engine
 * reason rides `cause`/the log line, never the wire (a filesystem or ffmpeg
 * message can carry paths).
 */
/** Test-only exports (CONVENTIONS.md §3). */
export const __test = { avActionFail };

function avActionFail(reason: string, cause?: unknown): never {
	throw new DedaloError('media.action_failed', {
		message: `media action failed: ${reason}`,
		cause,
	});
}

/**
 * Resolve the language-neutral media context for a component API action and
 * AUTHORIZE it through the write door (closure Step 3, SEC-2-media;
 * WC-2026-09-30-media-pair-scope). The identity's lang is the ontology's
 * (mediaToolLang: null for an untranslatable component, the request's project
 * lang for a translatable one — RCZ-138), and the path options are
 * record-scoped. Returns the context AND the grant it was built from, or THROWS the
 * registered refusal (ERRORS_SPEC §4 — a helper may exist only if it throws).
 *
 * ORDER, and why:
 *   1. coordinates — a positive integer id, BEFORE authentication (credless,
 *      DB-less; `request.invalid_source`);
 *   2. the write door — the section floor (= minLevel, so no door is weaker
 *      than the section-only gate it replaces), the (section, COMPONENT) pair
 *      (dd128-aware on a write, the read door's law on a read) and the RECORD
 *      SCOPE. The frozen PHP asked only the section; a profile explicitly
 *      denied the AV component cut fragments and deleted posterframes through
 *      the section grant, and any record id was reachable out of scope;
 *   3. the model — AFTER the pair and the scope, so an unauthorized caller
 *      cannot use `request.invalid_model` to probe the ontology;
 *   4. containment — the component belongs to the record's section.
 *
 * The identity is built from the GRANT, never re-read from the rqo.
 */
export async function resolveMediaActionContext(
	rqo: Rqo,
	context: ApiRequestContext,
	minLevel: 1 | 2,
	expectedModel: 'component_av' | 'component_3d',
	door: string = `media:${expectedModel}`,
): Promise<{ ctx: MediaContext; grant: RecordGrant }> {
	const { tipo, sectionTipo, sectionId } = mediaActionCoordinates(rqo);

	const principal = requirePrincipal(context);
	const grant = await authorizeRecordAccess(
		principal,
		{ section_tipo: sectionTipo, component_tipo: tipo, section_id: sectionId },
		{ mode: minLevel === 1 ? 'read' : 'write', level: minLevel, sectionFloor: minLevel, door },
	);

	const { mediaTypeOf } = await import('../../concepts/media.ts');
	await assertMediaActionModel(grant.componentTipo, expectedModel);
	// 4. CONTAINMENT (RCX-003): the component must be a node OF the record's
	//    section (virtual-aware). A rule-granted section (dd655 presets, dd1324
	//    tools — RULE_EDIT for any tipo on the caller's own record) otherwise
	//    carried ANY media tipo, and a user with no grant on that component wrote
	//    into its media tree. After the pair/scope like the model check, so it is
	//    no ontology probe for an unauthorized caller.
	const { assertMediaComponentOfSection } = await import('../../media/tool_support.ts');
	await assertMediaComponentOfSection(grant.componentTipo, grant.sectionTipo);
	const spec = mediaTypeOf(expectedModel);
	if (spec === null) avActionFail(`${expectedModel} media spec unavailable`);

	// THE MEDIA LANGUAGE (RCZ-138): the ontology decides, as for every media tool
	// (mediaToolLang) — a translatable av/3d stores one item and one file set per
	// lang, so a lang-null identity addressed files that never exist and its
	// write-back overwrote every lang's files_info with that empty scan.
	const lang = await mediaActionLang(rqo, grant.componentTipo);
	const { resolveMediaPathOptions } = await import('../../media/ontology_path.ts');
	const identity = {
		componentTipo: grant.componentTipo,
		sectionTipo: grant.sectionTipo,
		sectionId: grant.sectionId,
		lang,
	};
	// RECORD-SCOPED (the grant's section_id): `additional_path`'s bucket is this
	// record's sibling value, where the ingest wrote.
	const pathOpts = await resolveMediaPathOptions(
		grant.componentTipo,
		grant.sectionTipo,
		grant.sectionId,
	);
	// WHICH ORIGINAL IS CURRENT is the record's own statement (RDA-081).
	// lazy:cold a media tool action of the component APIs, never the read path
	const { withStoredOriginal } = await import('../../media/tool_support.ts');
	return {
		ctx: { spec, identity, pathOpts: await withStoredOriginal(pathOpts, identity) },
		grant,
	};
}

/**
 * Step 1 — the coordinates, credless and DB-less: a tipo, a section tipo and a
 * positive integer section id, or `request.invalid_source`.
 */
function mediaActionCoordinates(rqo: Rqo): {
	tipo: string;
	sectionTipo: string;
	sectionId: number;
} {
	const source = (rqo.source ?? {}) as {
		tipo?: string;
		section_tipo?: string;
		section_id?: unknown;
	};
	const tipo = textOrEmpty(source.tipo);
	const sectionTipo = textOrEmpty(source.section_tipo);
	const sectionId = Number(source.section_id);
	if (tipo === '' || sectionTipo === '' || !isPositiveInteger(sectionId)) {
		throw new DedaloError('request.invalid_source', {
			message:
				'media action: source.tipo, source.section_tipo and a positive source.section_id are required',
		});
	}
	return { tipo, sectionTipo, sectionId };
}

/** A source field as text: '' when absent. */
function textOrEmpty(value: string | undefined): string {
	return String(value ?? '');
}

/** A positive integer (a section id). */
function isPositiveInteger(value: number): boolean {
	return Number.isInteger(value) && value > 0;
}

/** Step 3 — the granted component is the action's model, or `request.invalid_model`. */
async function assertMediaActionModel(
	componentTipo: string,
	expectedModel: 'component_av' | 'component_3d',
): Promise<void> {
	const { getModelByTipo } = await import('../../ontology/resolver.ts');
	const model = await getModelByTipo(componentTipo);
	if (model !== expectedModel) {
		throw new DedaloError('request.invalid_model', {
			message: `media action: component ${componentTipo} is not ${expectedModel}`,
			coordinates: { tipo: componentTipo, model: model ?? 'null', expected: expectedModel },
		});
	}
}

/**
 * The media lang of the action (RCZ-138): mediaToolLang over the component's
 * translatability and the requested lang (`options.lang`, else `source.lang`).
 */
async function mediaActionLang(rqo: Rqo, componentTipo: string): Promise<string | null> {
	const { mediaToolLang } = await import('../../media/tool_support.ts');
	const { getTranslatableByTipo } = await import('../../ontology/resolver.ts');
	const requested =
		(rqo.options as { lang?: unknown } | undefined)?.lang ??
		(rqo.source as { lang?: unknown } | undefined)?.lang;
	return mediaToolLang(await getTranslatableByTipo(componentTipo), requested);
}

/**
 * Write the record's files_info back after a posterframe action changed what is
 * on disk — the persistence half these handlers owe the filesystem cores.
 *
 * The posterframe cores are filesystem-only BY DESIGN (so they can be gated
 * against a scratch tree with real binaries), which means nobody was persisting
 * the thumb they build. On av that stayed invisible: `component_emit` re-scans av
 * on every read. On 3d it was not — a posterframe captured in the browser wrote a
 * thumb the stored index never learned about, so the record's list view kept
 * showing the placeholder until some unrelated action re-scanned it.
 *
 * `reconcileStoredFilesInfo` NEVER mints: a component with no stored item is left
 * alone (that is the passive-scan rule — only the operator's explicit sync_files
 * may create one). Failures are logged, never thrown: the file operation already
 * happened, and the panel's own re-scan will show the truth.
 */
export async function persistMediaFilesInfo(ctx: MediaContext): Promise<void> {
	try {
		const { scanFilesInfo } = await import('../../media/files_info.ts');
		const { reconcileStoredFilesInfo } = await import('../../media/tools/files_info_persist.ts');
		const { identity, spec, pathOpts } = ctx;
		await reconcileStoredFilesInfo({
			sectionTipo: identity.sectionTipo,
			sectionId: identity.sectionId,
			componentTipo: identity.componentTipo,
			lang: identity.lang,
			freshFilesInfo: scanFilesInfo(spec, identity, pathOpts),
		});
	} catch (error) {
		reportDegraded('media', 'files_info_persist_failed', error);
	}
}

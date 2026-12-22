/**
 * dd_core_api::get_element_context — the action handler, registered in the dd_core_api
 * table (../dd_core_api.ts) that dispatch.ts's ACTION_REGISTRY carries (plan
 * Q3.7: one module per action, moved verbatim out of the coreApiActions
 * literal — the table holds nothing but these modules' handlers;
 * core_api_action_modules_tripwire). Helpers only this action uses live here;
 * the read gates shared with other actions live in ../core_read_gates.ts.
 */

import { isAreaModel } from '../../../concepts/area.ts';
import { ok } from '../../../errors/convert.ts';
import { DedaloError } from '../../../errors/dedalo_error.ts';
import { currentDataLang } from '../../../resolve/request_lang.ts';
import { getPermissions } from '../../../security/permissions.ts';
import { type ActionHandler, requirePrincipal } from '../../handler_context.ts';

export const getElementContextAction: ActionHandler = async (rqo, context) => {
	// One element's structure context, no data (PHP get_element_context →
	// element get_json(get_context=true, get_data=false)). Covers
	// section/component models; area/tool element contexts are ledgered.
	const { buildStructureContext } = await import('../../../resolve/structure_context.ts');
	const principal = requirePrincipal(context);
	const source = rqo.source ?? {};

	// TOOL branch (PHP get_element_context tool branch): the client's
	// open_tool string path sends source:{model:'tool_x'} with NO tipo.
	// Require the tool to be authorized for the caller, then return its
	// full tool context (tipo/lang/labels/description/developer included).
	if (
		source.tipo === undefined &&
		typeof source.model === 'string' &&
		/^tool_[a-z0-9_]+$/.test(source.model)
	) {
		const { buildToolElementContext } = await import('../../../tools/registry.ts');
		const toolName = source.model;
		// The one grant decision (tools/security.ts — closure Step 3 req 8), asked
		// of the PRINCIPAL `requirePrincipal` guarantees — never of a session
		// object it does not (the coverage plan's D8/L6 null dereference: a
		// session-less call used to THROW a 500 here instead of the 403).
		const { assertToolGranted } = await import('../../../tools/security.ts');
		await assertToolGranted(principal, toolName);
		const toolContext = await buildToolElementContext(toolName);
		return {
			status: 200,
			body: ok(toolContext !== null ? [toolContext] : [], { requestId: context.requestId }),
		};
	}

	const tipo = source.tipo;
	if (tipo === undefined) {
		throw new DedaloError('request.invalid_source', {
			message: 'get_element_context: source.tipo is required',
		});
	}
	const sectionTipo = source.section_tipo ?? tipo;
	const mode = source.mode ?? 'list';
	// Omitted source.lang = the REQUEST's data lang (PHP DEDALO_DATA_LANG), never
	// an install literal: get_instance builds a model-less component from this
	// context's lang — a literal reads a translatable field in the wrong
	// language (WC-2026-10-20-element-context-default-lang).
	const lang = source.lang ?? currentDataLang();
	const { getModelByTipo } = await import('../../../ontology/resolver.ts');
	const model = source.model ?? (await getModelByTipo(tipo));
	// Covered element families: sections, components, and the area models
	// (area, area_root, area_admin, … — plain ontology nodes whose context
	// the generic structure builder resolves). Tool element contexts are
	// still ledgered. The area default request_config null-skeleton is
	// ledgered too (TS area entries omit the key).
	const isCoveredModel =
		model !== null && (model === 'section' || model.startsWith('component_') || isAreaModel(model));
	if (!isCoveredModel) {
		throw new DedaloError('request.invalid_model', {
			message: `get_element_context: model '${model}' not implemented (section/component/area only)`,
			coordinates: { tipo, model: model ?? 'null' },
		});
	}
	// Read gate: level >= 1 on (section_tipo, tipo) — PHP assert_section_permission.
	const permissions = await getPermissions(principal, sectionTipo, tipo);
	if (permissions < 1) {
		throw new DedaloError('perm.denied', { coordinates: { section_tipo: sectionTipo, tipo } });
	}
	const entry = await buildStructureContext({
		configFrom: { source: 'own', reason: 'element-context-request' },
		tipo,
		sectionTipo,
		mode,
		lang,
		// An explicit source.lang is kept by a TRANSLITERABLE component
		// (with_lang_versions / component_iri — resolver.ts elementLang); an
		// omitted one is NOT an ask, so such a component's context — and the
		// model-less client instance built from it (instances.js copies
		// context.lang) — runs in its lg-nolan base, never the ambient
		// default above. Translatable elements and areas keep `lang` either way.
		requestedLang: typeof source.lang === 'string' && source.lang !== '' ? source.lang : null,
		permissions,
		// P1-3 / SEC-13: WITH the principal, so a section context's buttons pass
		// the per-button grant (buildSectionButtons) — without it the builder
		// takes the caller-cap path and emits every button, level 0 included.
		principal,
	});
	return {
		status: 200,
		body: ok(entry !== null ? [entry] : [], { requestId: context.requestId }),
	};
};

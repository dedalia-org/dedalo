/**
 * DISCOVERY tools — the ontology tier an LLM uses BEFORE touching records:
 * list the sections it may read, map a section's fields (labels, simplified
 * types, portal targets), resolve human names to tipos, and validate a
 * relational path. The golden rule these tools serve: NEVER guess a tipo —
 * resolve it (rewrite/ai/mcp_review.md §2).
 *
 * ACL honesty: dedalo_list_sections filters by the principal's real read
 * level (getPermissions >= 1), so discovery never advertises a section the
 * user could not open through the web client. Field/structure metadata for a
 * readable section is the same structure the client renders — no record data
 * is exposed here.
 */

import { z } from 'zod';
import { isValidTipo } from '../../../core/concepts/ontology.ts';
import { SCALAR_BOUNDS } from '../../../core/concepts/scalar_bounds.ts';
import { DedaloError } from '../../../core/errors/dedalo_error.ts';
import { labelByTipo, resolveLabel } from '../../../core/ontology/labels.ts';
import {
	findRecordTable,
	getModelByTipo,
	getPropertiesByTipo,
	listSectionNodes,
	type OntologySubtreeNode,
} from '../../../core/ontology/resolver.ts';
import { editScopeComponents } from '../../../core/ontology/virtual_scope.ts';
import { buildRequestConfigForElement } from '../../../core/relations/request_config/build.ts';
import {
	extractSqoSectionTipos,
	type RequestConfigContext,
} from '../../../core/relations/request_config/explicit.ts';
import { currentDataLang } from '../../../core/resolve/request_lang.ts';
import { assertValidTipo } from '../../../core/search/identifier_gate.ts';
import { getPermissions, type Principal } from '../../../core/security/permissions.ts';
import {
	type LabelCandidate,
	pickUnambiguous,
	resolveFieldCandidates,
	resolveSectionCandidates,
} from '../label_resolution.ts';
import { defineTool, type ToolSpec, toolLang } from '../tool_spec.ts';

/**
 * Simplified field types for the agent view (adopted from the PHP
 * agent_view_builder SIMPLIFIED_TYPE_MAP, re-keyed to the TS model census in
 * src/core/components/). Unlisted component models fall back to 'text'.
 */
export const SIMPLIFIED_TYPE_MAP: Record<string, string> = {
	component_input_text: 'text',
	component_input_text_large: 'text',
	component_email: 'text',
	component_iri: 'text',
	component_text_area: 'html',
	component_html_text: 'html',
	component_number: 'number',
	component_calculation: 'number',
	component_section_id: 'number',
	component_date: 'date',
	component_geolocation: 'geo',
	component_portal: 'link',
	component_autocomplete: 'link',
	component_autocomplete_hi: 'link',
	component_select: 'link',
	component_select_lang: 'link',
	component_radio_button: 'link',
	component_check_box: 'link',
	component_relation_model: 'link',
	component_relation_parent: 'link',
	component_relation_children: 'link',
	component_relation_related: 'link',
	component_relation_index: 'link',
	component_dataframe: 'link',
	component_filter: 'link',
	component_filter_master: 'link',
	component_publication: 'link',
	component_external: 'link',
	component_av: 'media',
	component_image: 'media',
	component_pdf: 'media',
	component_svg: 'media',
	component_3d: 'media',
	component_json: 'misc',
	component_state: 'misc',
};

/** Models whose values are locator lists — they get a `target_sections` hint.
 * Exported for the ontology LLM-map export (llm_map.ts), which reuses the
 * same link/target semantics the live discovery tools apply. */
export const LINK_TARGET_MODELS: ReadonlySet<string> = new Set([
	'component_portal',
	'component_autocomplete',
	'component_autocomplete_hi',
	'component_select',
	'component_radio_button',
	'component_check_box',
	'component_relation_model',
	'component_relation_related',
	'component_relation_index',
	'component_dataframe',
]);

/**
 * Models excluded from the agent field map (PHP EXCLUDED_MODELS, TS census):
 * security surfaces, internal plumbing, and derived/inverse views an agent
 * must not write through.
 */
const EXCLUDED_MODELS: ReadonlySet<string> = new Set([
	'component_password',
	'component_security_access',
	'component_security_tools',
	'component_info',
	'component_inverse',
	'component_filter_records',
]);

/** One field of a section map. */
export interface SectionMapField {
	tipo: string;
	label: string | null;
	model: string;
	/** Simplified type: text | html | number | date | geo | link | media | misc. */
	type: string;
	/** For link fields: the section tipos this field's locators point at. */
	target_sections?: string[];
}

/**
 * List the sections the principal may READ (level >= 1), with their labels.
 * The census is ontology-cached; the per-section level check runs against the
 * user's in-memory permissions table, so this stays one DB roundtrip per
 * process, not per call.
 */
export async function listSections(
	principal: Principal,
	input: { lang?: string },
): Promise<{ sections: { tipo: string; label: string | null }[] }> {
	const sections: { tipo: string; label: string | null }[] = [];
	for (const node of await listSectionNodes()) {
		// Only real record-bearing sections (a matrix table resolves) …
		if ((await findRecordTable(node.tipo)) === null) continue;
		// … the principal may read.
		if ((await getPermissions(principal, node.tipo, node.tipo)) < 1) continue;
		sections.push({
			tipo: node.tipo,
			label:
				// An omitted lang is the REQUEST DATA lang (owner ruling 2026-11-22:
				// the work-system MCP speaks the data language), never the interface one.
				resolveLabel(node.term, input.lang ?? currentDataLang()),
		});
	}
	return { sections };
}

/**
 * The fields of a section, filtered to agent-visible models: those its EDIT FORM shows
 * (editScopeComponents — a virtual section shows its real section's components minus the
 * subtrees its exclude_elements names, and never a component it declares itself). Judging
 * it by "has it a component of its own" hid the real section's fields behind that one.
 * The ONE field table of a section: what describe_section lists is what search,
 * find_or_create and the write tools resolve (RDA-462).
 */
export async function sectionFieldNodes(sectionTipo: string): Promise<OntologySubtreeNode[]> {
	return (await editScopeComponents(sectionTipo)).filter(
		(node) => node.model !== null && !EXCLUDED_MODELS.has(node.model),
	);
}

/**
 * Resolve a field reference (tipo or label) to exactly one component tipo of
 * a section — the write-tool twin of resolveReadableSectionReference (coded
 * not_found / label_ambiguous with candidates).
 *
 * THE SECTION READ GRANT IS ASKED HERE, first (SEC7-125, RDA-401): not_found and the
 * candidates describe the section's schema, so every tool that takes a `field` answers a
 * caller without the grant one `perm.denied`, whatever the reference matches.
 */
export async function resolveFieldReference(
	principal: Principal,
	sectionTipo: string,
	reference: string,
): Promise<string> {
	if ((await getPermissions(principal, sectionTipo, sectionTipo)) < 1) {
		throw new DedaloError('perm.denied', {
			message: `mcp.resolve.field: no read grant on section ${sectionTipo}`,
			coordinates: { section_tipo: sectionTipo },
		});
	}
	// A well-formed tipo passes through the identifier gate directly — the SAME
	// format-only philosophy the human write path applies (membership is NOT
	// enforced anywhere in Dédalo; the projects-scope + level>=2 gates are the
	// authorization boundary, and over-restricting here would diverge from the
	// human API's parity contract — security pass F5, considered and declined).
	if (isValidTipo(reference)) {
		return assertValidTipo(reference, 'mcp.resolve.field');
	}
	const candidates = await readableFieldCandidates(principal, sectionTipo, reference);
	const picked = pickUnambiguous(candidates);
	if (picked !== null) return assertValidTipo(picked.tipo, 'mcp.resolve.field');
	if (candidates.length === 0) {
		throw new DedaloError('resource.not_found', {
			publicMessage: `Field '${reference}' does not exist in section '${sectionTipo}'.`,
		});
	}
	throw new DedaloError('mcp.label_ambiguous', {
		publicMessage: `Several fields match '${reference}'.`,
		extend: {
			candidates: candidates.slice(0, 10),
		},
	});
}

/** The section's fields matching a reference that the principal holds a read grant on. */
async function readableFieldCandidates(
	principal: Principal,
	sectionTipo: string,
	reference: string,
): Promise<LabelCandidate[]> {
	return readableCandidates(
		principal,
		sectionTipo,
		resolveFieldCandidates(reference, await sectionFieldNodes(sectionTipo)),
	);
}

/**
 * The label matches the caller may know of: those it holds a read grant on. Asked BEFORE
 * one is picked, by every tool that takes a label, search included (RDA-780) — so one label
 * is one field to them all, and no refusal names a withheld one.
 */
export async function readableCandidates(
	principal: Principal,
	sectionTipo: string,
	candidates: readonly LabelCandidate[],
): Promise<LabelCandidate[]> {
	const readable: LabelCandidate[] = [];
	for (const candidate of candidates) {
		if ((await getPermissions(principal, sectionTipo, candidate.tipo)) >= 1)
			readable.push(candidate);
	}
	return readable;
}

/** Resolve a link component's target section tipos via its request_config.
 * Exported for the ontology LLM-map export (llm_map.ts). */
export async function linkTargetSections(
	componentTipo: string,
	sectionTipo: string,
	lang: string,
): Promise<string[]> {
	try {
		const properties = await getPropertiesByTipo(componentTipo);
		const context: RequestConfigContext = {
			ownerTipo: componentTipo,
			ownerSectionTipo: sectionTipo,
			mode: 'edit',
			ownerIsSection: false,
			lang,
		};
		const config = await buildRequestConfigForElement(properties, context);
		return extractSqoSectionTipos(config[0]);
	} catch {
		// A malformed request_config must not break discovery of the whole map.
		return [];
	}
}

/** The fields of a section the principal holds a read grant on (SEC7-124, RDA-148). */
async function buildSectionMapFields(
	principal: Principal,
	sectionTipo: string,
	lang: string,
): Promise<SectionMapField[]> {
	const fields: SectionMapField[] = [];
	for (const node of await sectionFieldNodes(sectionTipo)) {
		if ((await getPermissions(principal, sectionTipo, node.tipo)) < 1) continue;
		const model = node.model as string;
		const field: SectionMapField = {
			tipo: node.tipo,
			label: resolveLabel(node.term, lang),
			model,
			type: SIMPLIFIED_TYPE_MAP[model] ?? 'text',
		};
		if (LINK_TARGET_MODELS.has(model)) {
			const targets = await linkTargetSections(node.tipo, sectionTipo, lang);
			if (targets.length > 0) field.target_sections = targets;
		}
		fields.push(field);
	}
	return fields;
}

/**
 * Describe one section: every agent-visible field the caller may read, with label, model,
 * simplified type, and (for link fields) target sections. Accepts a tipo or a
 * human name in any language.
 */
export async function describeSection(
	principal: Principal,
	input: { section: string; lang?: string },
): Promise<{
	section_tipo: string;
	label: string | null;
	fields: SectionMapField[];
}> {
	// The readable sections alone (SEC7-125), one exact name winning over looser matches
	// (RDA-146) — the resolver dedalo_resolve_path uses.
	const sectionTipo = await resolveReadableSectionReference(principal, input.section);
	if ((await getModelByTipo(sectionTipo)) !== 'section') {
		throw new DedaloError('resource.not_found', {
			publicMessage: `No section matches '${input.section}'.`,
		});
	}
	// An omitted lang is the REQUEST DATA lang (the request-language law, T2
	// B10; owner ruling 2026-11-22: the work-system MCP speaks the data
	// language) — never a literal, never the interface language.
	const lang = input.lang ?? currentDataLang();
	const fields = await buildSectionMapFields(principal, sectionTipo, lang);
	return {
		section_tipo: sectionTipo,
		label: await labelByTipo(sectionTipo, lang),
		fields,
	};
}

/**
 * Resolve a human name to ranked tipo candidates — sections by default, or a
 * field within a given section. Returns ALL candidates (never auto-picks):
 * the model chooses and then uses the tipo.
 */
export async function resolveOntologyName(
	principal: Principal,
	input: { name: string; section_tipo?: string },
): Promise<{ candidates: (LabelCandidate & { model?: string | null })[] }> {
	if (input.section_tipo !== undefined) {
		const sectionTipo = assertValidTipo(input.section_tipo, 'mcp.resolve.section_tipo');
		// SEC7-124: require read grant on the section and filter returned field candidates.
		if ((await getPermissions(principal, sectionTipo, sectionTipo)) < 1) {
			return { candidates: [] };
		}
		const permitted = await readableFieldCandidates(principal, sectionTipo, input.name);
		const candidates: (LabelCandidate & { model?: string | null })[] = [];
		for (const candidate of permitted.slice(0, 10))
			candidates.push({ ...candidate, model: await getModelByTipo(candidate.tipo) });
		return { candidates };
	}
	const candidates = await resolveSectionCandidates(input.name);
	const permitted: (LabelCandidate & { model?: string | null })[] = [];
	for (const candidate of candidates) {
		if ((await getPermissions(principal, candidate.tipo, candidate.tipo)) < 1) continue;
		permitted.push({ ...candidate, model: 'section' });
		if (permitted.length >= 10) break;
	}
	return { candidates: permitted };
}

/**
 * Resolve a section reference (tipo or human name) restricted to sections the
 * principal can read (SEC7-125), preventing unauthorized section enumeration via
 * `mcp.label_ambiguous` candidate lists.
 */
async function resolveReadableSectionReference(
	principal: Principal,
	reference: string,
): Promise<string> {
	const candidates = await resolveSectionCandidates(reference);
	const readable: typeof candidates = [];
	for (const candidate of candidates) {
		if ((await getPermissions(principal, candidate.tipo, candidate.tipo)) >= 1) {
			readable.push(candidate);
		}
	}
	const picked = pickUnambiguous(readable);
	if (picked !== null) return assertValidTipo(picked.tipo, 'mcp.resolve.section');
	if (readable.length === 0) {
		throw new DedaloError('resource.not_found', {
			publicMessage: `No section matches '${reference}'.`,
		});
	}
	throw new DedaloError('mcp.label_ambiguous', {
		publicMessage: `Several sections match '${reference}'.`,
		extend: {
			candidates: readable.slice(0, 10),
		},
	});
}

async function resolveReadableFieldReference(
	principal: Principal,
	sectionTipo: string,
	fieldReference: string,
): Promise<string> {
	const readableCandidates = await readableFieldCandidates(principal, sectionTipo, fieldReference);
	const picked = pickUnambiguous(readableCandidates);
	if (picked !== null) return assertValidTipo(picked.tipo, 'mcp.resolve_path.component');
	if (readableCandidates.length === 0) {
		throw new DedaloError('resource.not_found', {
			publicMessage: `Field '${fieldReference}' of section '${sectionTipo}' does not exist.`,
		});
	}
	throw new DedaloError('mcp.label_ambiguous', {
		publicMessage: `Field '${fieldReference}' of section '${sectionTipo}' is ambiguous.`,
		extend: { candidates: readableCandidates.slice(0, 10) },
	});
}

/**
 * Validate a relational path (section → link field → section → … → field) and
 * return the SQO path array a cross-section search filter needs. Each hop may
 * be a tipo or a human label; link hops are checked against the field's real
 * target sections, so an invalid traversal fails HERE with a precise message,
 * not deep in the SQL assembler.
 */
export async function resolvePath(
	principal: Principal,
	input: { path: string[] },
): Promise<{ path: { section_tipo: string; component_tipo: string }[] }> {
	if (input.path.length < 2) {
		throw new DedaloError('request.invalid', {
			publicMessage: 'A path needs at least [section, field].',
		});
	}
	const steps: { section_tipo: string; component_tipo: string }[] = [];
	// SEC7-124 / SEC7-125: filter section candidates by read grant before ambiguity check.
	let sectionTipo = await resolveReadableSectionReference(principal, input.path[0] as string);
	let index = 1;
	while (index < input.path.length) {
		const fieldReference = input.path[index] as string;
		const componentTipo = await resolveReadableFieldReference(
			principal,
			sectionTipo,
			fieldReference,
		);
		steps.push({ section_tipo: sectionTipo, component_tipo: componentTipo });
		index += 1;
		if (index >= input.path.length) break;
		// There are more hops: this field must be a link whose targets contain
		// the next section.
		const nextReference = input.path[index] as string;
		const nextSection = await resolveReadableSectionReference(principal, nextReference);
		const targets = await linkTargetSections(componentTipo, sectionTipo, currentDataLang());
		if (!targets.includes(nextSection)) {
			throw new DedaloError('request.invalid', {
				publicMessage: `Field '${componentTipo}' does not link to section '${nextSection}'.`,
			});
		}
		sectionTipo = nextSection;
		index += 1;
	}
	return { path: steps };
}

// ---------------------------------------------------------------------------
// Specs
// ---------------------------------------------------------------------------

const READ_ANNOTATIONS = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: false,
} as const;

export const DISCOVERY_SPECS: ToolSpec[] = [
	defineTool({
		name: 'dedalo_list_sections',
		title: 'List sections',
		description:
			'List every Dédalo section the configured user may read, as ' +
			'{tipo, label}. Call this FIRST to learn what exists; then ' +
			'dedalo_describe_section for the fields of one section.',
		tier: 'agent',
		write: false,
		annotations: { ...READ_ANNOTATIONS },
		inputShape: {
			lang: toolLang()
				.optional()
				.describe('Label language, e.g. "lg-eng" or "lg-spa" (default: the data language).'),
		},
		handler: listSections,
	}),
	defineTool({
		name: 'dedalo_describe_section',
		title: 'Describe a section',
		description:
			"Full field map of one section: every field's tipo, label, model, " +
			'simplified type (text/html/number/date/geo/link/media/misc) and, for ' +
			'link fields, the target section tipos. Accepts a section tipo or a ' +
			'human name in any language.',
		tier: 'agent',
		write: false,
		annotations: { ...READ_ANNOTATIONS },
		inputShape: {
			section: z
				.string()
				.describe('Section tipo (e.g. "rsc197") or human name (e.g. "People", "Personas").'),
			lang: toolLang().optional().describe('Label language (default: the data language).'),
		},
		handler: describeSection,
	}),
	defineTool({
		name: 'dedalo_resolve',
		title: 'Resolve a name to tipos',
		description:
			'Resolve a human name to ranked ontology tipo candidates — sections ' +
			'by default, or fields of one section when section_tipo is given. ' +
			'Accent- and case-insensitive. NEVER guess a tipo: resolve it here first.',
		tier: 'agent',
		write: false,
		annotations: { ...READ_ANNOTATIONS },
		inputShape: {
			name: z.string().describe('The human name to resolve, e.g. "People" or "Surname".'),
			section_tipo: z
				.string()
				.optional()
				.describe('Resolve field names within this section instead of section names.'),
		},
		handler: resolveOntologyName,
	}),
	defineTool({
		name: 'dedalo_resolve_path',
		title: 'Resolve a relational path',
		description:
			'Validate a relational path (section → link field → section → … → field), ' +
			'by tipo or human label, and return the SQO path array for cross-section ' +
			'search filters. Example: ["Oral History", "Informant", "People", "Surname"].',
		tier: 'agent',
		write: false,
		annotations: { ...READ_ANNOTATIONS },
		inputShape: {
			// bounded as the SQO path it becomes (RCZ-024): a section and a field per step
			path: z
				.array(z.string())
				.min(2)
				.max(2 * SCALAR_BOUNDS.pathSteps)
				.describe('Alternating section / link-field / … / leaf-field references.'),
		},
		handler: resolvePath,
	}),
];

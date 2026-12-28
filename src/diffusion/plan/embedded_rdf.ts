/**
 * RDF IN A COLUMN, the compile half (`parser_global::rdf_document`,
 * WC-2026-12-28-rdf-document-column): a field whose value is the record's document of an RDF
 * element of the same diffusion domain — the document that element writes to its own file.
 *
 * The element is compiled by the ONE element compiler (injected as `validate`: no import back into
 * compile.ts) and kept in PublicationPlan.embeddedRdf; resolve/rdf_column.ts builds the document.
 * An element outside the domain leaves the column empty, reported. One that is there and cannot
 * publish this section REFUSES the compile: a run would overwrite the published RDF with nothing.
 */

import { parserOptionProblem } from '../parsers/option_rules.ts';
import type { PlanValidationResult } from './compile.ts';
import type { FieldPlan, PlanDegradation, PublicationPlan, SectionPlan } from './types.ts';
import { findElementNodes, type VirtualDiffusionTree } from './virtual_tree.ts';

export const RDF_DOCUMENT_FN = 'parser_global::rdf_document';

/** Why the field cannot hold an RDF document, or null: the document is its only source. */
function columnProblem(
	process: Readonly<Record<string, unknown>>,
	steps: readonly Record<string, unknown>[],
): string | null {
	if (steps.length > 1) return `'${RDF_DOCUMENT_FN}' must be the only parser step`;
	if (process.ddo_map !== undefined) {
		return `'${RDF_DOCUMENT_FN}' reads no component: remove the ddo_map`;
	}
	if (![undefined, 'string'].includes(process.output_format as string | undefined)) {
		return `'${RDF_DOCUMENT_FN}' publishes text: 'output_format' must be 'string' or absent (got ${JSON.stringify(process.output_format)})`;
	}
	return parserOptionProblem(RDF_DOCUMENT_FN, steps[0]?.options);
}

/** The RDF element a field's parser names, the problem that refuses it, or null (another field). */
export function rdfColumnOf(
	properties: Record<string, unknown> | null,
	steps: readonly Record<string, unknown>[] | null,
): { elementTipo: string } | { problem: string } | null {
	const step = steps?.find((candidate) => candidate?.fn === RDF_DOCUMENT_FN);
	if (steps === null || step === undefined) return null;
	const problem = columnProblem((properties?.process ?? {}) as Record<string, unknown>, steps);
	if (problem !== null) return { problem };
	const options = step.options as { diffusion_element_tipo: string };
	return { elementTipo: options.diffusion_element_tipo };
}

/** The domain's element of that tipo, else its aliases: a domain usually publishes an alias. */
function elementsNamed(tree: VirtualDiffusionTree, elementTipo: string): string[] {
	const elements = findElementNodes(tree);
	const named = elements.filter((node) => node.tipo === elementTipo);
	const found = named.length > 0 ? named : elements.filter((n) => n.realTipo === elementTipo);
	return [...new Set(found.map((node) => node.tipo))];
}

interface Diagnostics {
	errors: string[];
	warnings: string[];
	degradations: PlanDegradation[];
}

export interface EmbeddedRdfContext {
	tree: VirtualDiffusionTree;
	/** compile.ts validateElementPlan, with this compile's options. */
	validate: (elementTipo: string) => Promise<PlanValidationResult>;
	diagnostics: Diagnostics;
}

function reportNotInDomain(
	{ tree, diagnostics }: EmbeddedRdfContext,
	field: FieldPlan,
	elementTipo: string,
): void {
	diagnostics.degradations.push({
		fieldId: field.id,
		columnName: field.columnName,
		reason: 'rdf_element_not_in_domain',
		ddoTipo: '',
		disabledDdoTipos: [],
		message:
			`field '${field.id}' (${field.columnName}): the RDF element '${elementTipo}' is not in the ` +
			`diffusion domain '${tree.domainName}', so the column publishes EMPTY. Add the element (or ` +
			'an alias of it) to the domain, or correct the option, in the ontology.',
	});
}

/** The element's plan, its findings carried into the host's report under its name. */
async function compileEmbedded(
	{ validate, diagnostics }: EmbeddedRdfContext,
	elementTipo: string,
): Promise<PublicationPlan | string> {
	const { result, errors, warnings, degradations } = await validate(elementTipo);
	const named = `RDF element '${elementTipo}'`;
	diagnostics.warnings.push(...warnings.map((warning) => `${named}: ${warning}`));
	diagnostics.degradations.push(
		...degradations.map((entry) => ({ ...entry, message: `${named}: ${entry.message}` })),
	);
	return result ?? `the ${named} does not compile: ${errors.join('; ')}`;
}

/** Why `plan` holds no document for the section's records, or null. */
function sectionProblem(plan: PublicationPlan, sectionTipo: string): string | null {
	const named = `element '${plan.elementTipo}'`;
	if (plan.rdf === undefined) return `the ${named} is not an RDF element (type '${plan.format}')`;
	const section = plan.sections.find((candidate) => candidate.sectionTipo === sectionTipo);
	if (section?.rdfClass !== undefined) return null;
	return `the RDF ${named} has no class for the section '${sectionTipo}'`;
}

/** The ONE element of the domain the field's option names; null when none or several (reported). */
function elementOf(
	context: EmbeddedRdfContext,
	field: FieldPlan,
	declared: string,
	where: string,
): string | null {
	const [elementTipo, ...others] = elementsNamed(context.tree, declared);
	if (elementTipo === undefined) {
		reportNotInDomain(context, field, declared);
		return null;
	}
	if (others.length === 0) return elementTipo;
	const aliases = [elementTipo, ...others].join(', ');
	context.diagnostics.errors.push(
		`${where}: '${declared}' has several aliases in the domain (${aliases}); name one`,
	);
	return null;
}

/** The compiled plan the field publishes from; null when it has none (reported). */
async function embeddedPlanOf(
	context: EmbeddedRdfContext,
	compiled: Map<string, PublicationPlan | string>,
	field: FieldPlan,
	sectionTipo: string,
	declared: string,
): Promise<PublicationPlan | null> {
	const where = `field '${field.id}' (${field.columnName})`;
	const elementTipo = elementOf(context, field, declared, where);
	if (elementTipo === null) return null;
	const plan = compiled.get(elementTipo) ?? (await compileEmbedded(context, elementTipo));
	compiled.set(elementTipo, plan);
	const problem = typeof plan === 'string' ? plan : sectionProblem(plan, sectionTipo);
	if (typeof plan !== 'string' && problem === null) return plan;
	context.diagnostics.errors.push(`${where}: ${problem}`);
	return null;
}

/**
 * Compile every RDF element the sections' fields name, once each, and point each field at the
 * element of the domain it resolved to. Returns the plan's `embeddedRdf`.
 */
export async function compileEmbeddedRdf(
	context: EmbeddedRdfContext,
	sections: readonly SectionPlan[],
): Promise<Pick<PublicationPlan, 'embeddedRdf'>> {
	const compiled = new Map<string, PublicationPlan | string>();
	const embeddedRdf: Record<string, PublicationPlan> = {};
	for (const { sectionTipo, fields } of sections) {
		for (const field of fields) {
			const declared = field.rdfElementTipo;
			if (declared === undefined) continue;
			const plan = await embeddedPlanOf(context, compiled, field, sectionTipo, declared);
			field.rdfElementTipo = plan?.elementTipo;
			if (plan !== null) embeddedRdf[plan.elementTipo] = plan;
		}
	}
	return Object.keys(embeddedRdf).length === 0 ? {} : { embeddedRdf };
}

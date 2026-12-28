/**
 * The compile half of a relation_list ddo's `service_filter`
 * (WC-2026-12-28-rdf-relation-list-service-filter): its place and its shape. The filter itself is
 * stored data, read and judged per run by resolve/service_filter.ts.
 */

import { isJsonObject } from '../../core/concepts/guards.ts';
import type { ServiceFilterRef } from './types.ts';

const KEYS = ['component_tipo', 'title', 'id'] as const;

/**
 * Why the ddo cannot carry one: it narrows the records a relation_list finds, and the element's
 * `service_type` selects the publication-services record that holds the filter.
 */
function placeProblem(model: string, inRdfElement: boolean): string | null {
	if (model !== 'relation_list') {
		return `is honoured on a relation_list ddo only (this one is ${model})`;
	}
	if (inRdfElement) return null;
	return "is honoured in an RDF element only: the element's service_type selects the record that holds the filter";
}

/** Exactly the three keys, each a non-empty string; null otherwise. */
function refOf(raw: unknown): ServiceFilterRef | null {
	if (!isJsonObject(raw) || Object.keys(raw).length !== KEYS.length) return null;
	const [componentTipo, title, id] = KEYS.map((key) => raw[key]);
	const values = [componentTipo, title, id];
	if (!values.every((value) => typeof value === 'string' && value !== '')) return null;
	return { componentTipo: String(componentTipo), title: String(title), id: String(id) };
}

/** The declared `service_filter`, or the sentence that refuses it. */
export async function compileServiceFilter(
	raw: unknown,
	model: string,
	inRdfElement: boolean,
	resolveModel: (tipo: string) => Promise<string | null>,
): Promise<{ ref: ServiceFilterRef } | { problem: string }> {
	const misplaced = placeProblem(model, inRdfElement);
	if (misplaced !== null) return { problem: misplaced };
	const ref = refOf(raw);
	if (ref === null) {
		return {
			problem: `must be {component_tipo, title, id}, three non-empty strings (got ${JSON.stringify(raw)})`,
		};
	}
	const holder = await resolveModel(ref.componentTipo);
	if (holder === 'component_json') return { ref };
	return {
		problem: `component_tipo '${ref.componentTipo}' must be a component_json (got ${holder ?? 'no ontology node'})`,
	};
}

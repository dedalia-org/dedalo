/**
 * RDF IN A COLUMN, the run half (`parser_global::rdf_document`, plan/embedded_rdf.ts): the record's
 * document as text, built by the ONE graph builder and written by the ONE serialiser, so a column
 * and the element's own file hold the same bytes. A leaf of the resolver, which lends the env.
 */

import type { MatrixRecord } from '../../core/db/matrix.ts';
import { DedaloError } from '../../core/errors/dedalo_error.ts';
import { serialiseRdfXml } from '../writers/rdf_xml_serialiser.ts';
import {
	buildRdfRecordGraph,
	type RdfGraphEnv,
	type RdfPropertyError,
	RdfSubjectError,
} from './rdf_graph.ts';
import { RdfNamespaceTable } from './rdf_graph_ir.ts';

/** The report's name for the record's own IRI, which no property holds. */
export const RDF_SUBJECT_ERROR_FIELD = '(rdf subject)';

export interface RdfColumnDocument {
	/** null = the record has no subject IRI, so no document (named in `errors`). */
	xml: string | null;
	errors: readonly RdfPropertyError[];
}

/**
 * Build one record's document. A subject IRI that cannot be built is a DEFINITION fault: the row
 * publishes without the document, because holding it back would freeze every other column. Any
 * other throw (a read that failed) is the caller's, which holds the row back.
 */
export async function rdfColumnDocument(
	env: RdfGraphEnv,
	record: MatrixRecord,
): Promise<RdfColumnDocument> {
	const { plan } = env;
	const section = plan.sections.find((entry) => entry.sectionTipo === record.section_tipo);
	if (section === undefined) {
		throw new DedaloError('internal.invariant', {
			message: `rdf column: element '${plan.elementTipo}' has no class for '${record.section_tipo}'`,
		});
	}
	try {
		const { graph, errors } = await buildRdfRecordGraph(env, section, record);
		return {
			xml: serialiseRdfXml(graph, new RdfNamespaceTable(plan.rdf?.namespaces ?? [])),
			errors,
		};
	} catch (error) {
		if (!(error instanceof RdfSubjectError)) throw error;
		const { reportSentence: message } = error;
		return {
			xml: null,
			errors: [{ fieldId: RDF_SUBJECT_ERROR_FIELD, message, cut: 'definition' }],
		};
	}
}

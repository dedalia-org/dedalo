/**
 * EVERY section and component tipo tool_bibliography_acquisition reads or writes
 * — ONE object, so a gate can rebind the whole set to a scratch `zz*` situation
 * (`withBibliographySeamForTests`) instead of the tool's fixed install sections,
 * which the suite database never holds (the generic-TLD law). Production reads
 * `BIBLIOGRAPHY_ACQUISITION_TARGETS`; no write path names a tipo any other way.
 * The twin of tool_numisdata_acquisition's AcquisitionTargets seam.
 *
 * The code / series-name CLAIMS (publication_claim.ts) take their keys from the
 * same object: the importers' own identity in production, the situation's under
 * a gate.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { DedaloError } from '../../../../../src/core/errors/dedalo_error.ts';
import type { HarvestDeps } from '../../../../../src/core/harvest/harvest.ts';
import { withHarvestTransportArmedForTests } from '../../../../../src/core/harvest/transport_arming.ts';
import { getTldFromTipo } from '../../../../../src/core/ontology/tld.ts';

export interface BibliographyTargets {
	/** rsc205 — VIRTUAL (relations -> rsc3), its records stamped 'rsc205'. */
	readonly publication: string;
	/** rsc137 — the dedup key (the importers' Code). */
	readonly code: string;
	readonly title: string;
	readonly authorship: string;
	readonly personalName: string;
	readonly pages: string;
	readonly abstract: string;
	readonly publisher: string;
	readonly seriesRelation: string;
	readonly seriesNumber: string;
	readonly issueNumber: string;
	readonly publicationDate: string;
	readonly url: string;
	readonly pdfUri: string;
	readonly document: string;
	readonly typologyRelation: string;
	/** A LOCATOR target only (match-only thesaurus), never written. */
	readonly typologySection: string;
	readonly standardNumber: string;
	readonly standardNumberTypeRelation: string;
	/** A LOCATOR target only (match-only thesaurus), never written. */
	readonly standardNumberTypeSection: string;
	/** rsc197 — also virtual (relations -> rsc75). */
	readonly peopleSection: string;
	readonly personSurname: string;
	readonly personGivenName: string;
	/** rsc212 — virtual (relations -> dd22), its records stamped 'rsc212'. */
	readonly seriesSection: string;
	/** rsc214 — the name the Zotero container-title link names. */
	readonly seriesName: string;
}

export const BIBLIOGRAPHY_ACQUISITION_TARGETS: BibliographyTargets = Object.freeze({
	publication: 'rsc205',
	code: 'rsc137', // component_input_text, "Code"
	title: 'rsc140', // component_input_text, "Title"
	authorship: 'rsc139', // component_autocomplete_hi -> rsc197 (People)
	personalName: 'rsc349', // component_input_text, quick-paste author text
	pages: 'rsc223', // component_input_text, "Pages. Physical description"
	abstract: 'rsc221', // component_text_area, parent rsc397 "Other descriptions" -> rsc3
	publisher: 'rsc219', // component_input_text, parent rsc129 (same group as Title)
	// component_portal -> rsc212 (Series), no autocomplete UI config in the ontology - doesn't
	// block a server-resolved write, same as numisdata147/161 not depending on their own UI config.
	seriesRelation: 'rsc211',
	seriesNumber: 'rsc384', // component_input_text, "Serie/magazine/collection number" (the volume)
	issueNumber: 'rsc222', // component_input_text, the issue - where tool_import_zotero writes it too
	publicationDate: 'rsc224', // component_date, date_mode: "range"
	url: 'rsc217', // component_iri
	pdfUri: 'rsc668', // component_iri
	document: 'rsc209', // component_pdf, direct field on the Publication record itself
	// Thesaurus-backed (component_select -> dd810), match-only (see ARTICLE_TYPOLOGY_SECTION_ID).
	typologyRelation: 'rsc138',
	typologySection: 'dd810',
	standardNumber: 'rsc147', // component_input_text, holds the ISBN/ISSN value itself
	standardNumberTypeRelation: 'rsc249',
	standardNumberTypeSection: 'dd292',
	peopleSection: 'rsc197',
	personSurname: 'rsc86',
	personGivenName: 'rsc85',
	seriesSection: 'rsc212',
	seriesName: 'rsc214',
});

/**
 * What a gate rebinds: the targets, and the harvesting door's scripted site
 * (HarvestDeps — its `hop` answers instead of a socket, so the post-commit PDF
 * write-back runs offline). The twin of tool_numisdata_acquisition's seam.
 */
export interface BibliographySeam {
	readonly targets: BibliographyTargets;
	readonly harvest?: HarvestDeps;
}

/**
 * THE SEAM. LIFECYCLE: request-scoped by construction — an AsyncLocalStorage
 * scope opened ONLY by `withBibliographySeamForTests` around one gate's call;
 * outside it the store is absent and the production targets apply. Carries no
 * identity.
 */
const bibliographySeam = new AsyncLocalStorage<BibliographySeam>();

/** The targets in force: a gate's rebinding inside its scope, else production. */
export function bibliographyTargets(): BibliographyTargets {
	return bibliographySeam.getStore()?.targets ?? BIBLIOGRAPHY_ACQUISITION_TARGETS;
}

/** The harvesting door's deps in force (a gate's scripted site), else the real transport. */
export function bibliographyHarvestDeps(): HarvestDeps | undefined {
	return bibliographySeam.getStore()?.harvest;
}

/**
 * Run `work` with the tool rebound to `seam` — TEST ISOLATION ONLY (gate
 * test/unit/tool_bibliography_acquisition_commit_native.test.ts).
 *
 * SCRATCH-ONLY: every rebound target must be the shipped tipo or sit under a
 * `zz` scratch TLD, else the seam REFUSES before `work` runs (internal.invariant).
 * The dd128 write census's `not-dd128` verdict rests on the targets being module
 * constants: a seam that could name any section would be a second, unbounded way
 * to address a write.
 */
export async function withBibliographySeamForTests<R>(
	seam: BibliographySeam,
	work: () => Promise<R>,
): Promise<R> {
	const shipped: Readonly<Record<string, string>> = { ...BIBLIOGRAPHY_ACQUISITION_TARGETS };
	for (const [field, tipo] of Object.entries(seam.targets)) {
		if (tipo === shipped[field]) continue;
		if (getTldFromTipo(tipo)?.startsWith('zz') === true) continue;
		throw new DedaloError('internal.invariant', {
			message: `tool_bibliography_acquisition: the test seam may only name zz scratch tipos ('${field}' = '${tipo}')`,
			coordinates: { field, tipo },
		});
	}
	return await bibliographySeam.run(seam, () => withHarvestTransportArmedForTests(work));
}

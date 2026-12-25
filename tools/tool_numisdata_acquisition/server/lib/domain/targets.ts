/**
 * tool_numisdata_acquisition's TEST SEAM, and the targets it rebinds — this file
 * holds nothing else (the seam census, numisdata_acquisition_seam_scope_native,
 * checks its shape): the targets object, the store, its accessors and the one
 * function that opens it. No other production file names that function.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { DedaloError } from '../../../../../src/core/errors/dedalo_error.ts';
import type { HarvestDeps } from '../../../../../src/core/harvest/harvest.ts';
import { withHarvestTransportArmedForTests } from '../../../../../src/core/harvest/transport_arming.ts';
import { getTldFromTipo } from '../../../../../src/core/ontology/tld.ts';

/**
 * EVERY section and component tipo this tool reads or writes — ONE object, so a
 * gate can rebind the whole set to a scratch `zz*` situation
 * (`withAcquisitionSeamForTests`) instead of the tool's fixed install sections,
 * which the suite database never holds (the generic-TLD law). Production reads
 * `NUMISDATA_ACQUISITION_TARGETS`; no write path names a tipo any other way.
 */
export interface AcquisitionTargets {
	readonly object: string;
	readonly weight: string;
	readonly diameter: string;
	readonly inventoryNumber: string;
	readonly dateText: string;
	readonly auctionRelation: string;
	readonly obverseDesign: string;
	readonly reverseDesign: string;
	readonly publicRemark: string;
	readonly sourceUri: string;
	readonly auctionSection: string;
	readonly auctionCompany: string;
	readonly entitySection: string;
	readonly entityName: string;
	readonly auctionNumberTitle: string;
	readonly auctionCode: string;
	readonly typeRelation: string;
	readonly typeSection: string;
	readonly typeCode: string;
	readonly typeCatalogueRelation: string;
	readonly catalogueSection: string;
	readonly catalogueName: string;
	readonly obversePortal: string;
	readonly reversePortal: string;
	readonly imageSection: string;
	readonly imageComponent: string;
}

export const NUMISDATA_ACQUISITION_TARGETS: AcquisitionTargets = Object.freeze({
	object: 'numisdata4',
	// material/mint/ruler/denomination/condition (thesaurus-linked) are still deliberately deferred.
	weight: 'numisdata133', // component_number
	diameter: 'numisdata135', // component_number
	inventoryNumber: 'numisdata151', // component_input_text, "Inventory number"
	dateText: 'numisdata1372', // component_input_text
	auctionRelation: 'numisdata147', // component_autocomplete -> numisdata224
	obverseDesign: 'numisdata763', // component_text_area, "Specific obverse design"
	reverseDesign: 'numisdata1029', // component_text_area, "Specific reverse design"
	// The lot's whole description, always (the two designs above are an extract of it, RDA-1459):
	// component_text_area, "Public remark".
	publicRemark: 'numisdata150',
	// component_iri "URI" (Documentation group), non-translatable. Real numisdata4 rows store it as
	// [{id, iri, lang:'lg-nolan'}] (an external object page, e.g. a museum collection URL). Holds the
	// lot's CANONICAL URL - rebuilt by its source adapter from the lot's own identity
	// (SourceAdapter.canonicalLotUrl), only when that identity is known - and is the
	// auction-independent dedup key.
	sourceUri: 'numisdata275',

	// numisdata224's own fields (confirmed via dd_ontology this session).
	auctionSection: 'numisdata224',
	// numisdata228 IS a relation, not free text (review item 9, confirmed against
	// 14,759/14,780 real numisdata224 rows): component_autocomplete -> rsc106
	// (Entity), display name on rsc116. Writing it as {id,value} text gets
	// silently dropped by validateRelationInsert's PHP-era 'bad_form' compat path
	// (saveComponentData still returns ok:true), so findExistingAuction's text
	// match never hits and every batch created a duplicate Auction with no
	// company linked. Resolved as a real relation below (findEntityByExactName /
	// resolveCompanySelectionByName / linkCompany).
	auctionCompany: 'numisdata228',
	entitySection: 'rsc106',
	entityName: 'rsc116', // the only field every real rsc106 record carries
	// "Number & title" is a genuinely COMBINED field — formatAuctionNumberTitle
	// uses the source's own title text, not the bare number. Since that's no
	// longer a stable dedup key on its own, the bare number is ALSO written to
	// `auctionCode` purely for findExistingAuction to match on.
	auctionNumberTitle: 'numisdata230', // component_input_text
	auctionCode: 'numisdata231', // component_input_text, "Code" (otherwise unused) — dedup key

	// numisdata3 ("Type") — a shared scholarly catalog-classification record
	// (Catalog system + Number, e.g. "ACIP" 1781). Read-only: findExistingType
	// only ever LINKS to an existing Type, never creates one — it's a shared
	// taxonomy entry (Mint/Denomination cross-links, weight/diameter averages
	// computed across every linked object), and auto-fabricating one from
	// scraped auction-house text risks polluting it in a way that's much harder
	// to notice than an extra Auction record. No match -> left unlinked, reported.
	typeRelation: 'numisdata161', // component_autocomplete -> numisdata3
	typeSection: 'numisdata3',
	typeCode: 'numisdata27', // component_input_text, "Code"/"Number"
	typeCatalogueRelation: 'numisdata309', // component_select -> numisdata300
	catalogueSection: 'numisdata300',
	catalogueName: 'numisdata303', // component_input_text, e.g. "ACIP", "MIB", "RPC"

	// Confirmed directly from the live numisdata256 ("Add images") ontology config.
	obversePortal: 'numisdata164',
	reversePortal: 'numisdata165',
	imageSection: 'rsc170', // the shared "resource" image record type
	imageComponent: 'rsc29', // component_image on rsc170
});

/** What a gate rebinds: the targets, and the harvesting door's scripted site (HarvestDeps). */
export interface AcquisitionSeam {
	readonly targets: AcquisitionTargets;
	readonly harvest?: HarvestDeps;
}

/**
 * THE SEAM. LIFECYCLE: request-scoped by construction — an AsyncLocalStorage
 * scope opened ONLY by `withAcquisitionSeamForTests` around one gate's call;
 * outside it the store is absent and the production targets + the real
 * harvesting transport apply. Carries no identity.
 */
const acquisitionSeam = new AsyncLocalStorage<AcquisitionSeam>();

/** The targets in force: a gate's rebinding inside its scope, else production. */
export function acquisitionTargets(): AcquisitionTargets {
	return acquisitionSeam.getStore()?.targets ?? NUMISDATA_ACQUISITION_TARGETS;
}

/** The harvesting door's deps in force (a gate's scripted site), else the real transport. */
export function acquisitionHarvestDeps(): HarvestDeps | undefined {
	return acquisitionSeam.getStore()?.harvest;
}

/**
 * Run `work` with this tool rebound to `seam` — TEST ISOLATION ONLY: the write
 * gate (test/unit/tool_numisdata_acquisition_commit_native.test.ts) drives
 * commit_lots against a scratch `zz*` situation and a scripted image site.
 *
 * SCRATCH-ONLY: every rebound target must be the shipped tipo or sit under a
 * `zz` scratch TLD, else the seam REFUSES before `work` runs (internal.invariant;
 * ai_spend's seamLedger/seamLimits twin). The dd128 write census's `not-dd128`
 * verdict rests on the targets being module constants: a seam that could name
 * any section would be a second, unbounded way to address a write.
 * Gate: numisdata_acquisition_seam_scope_native.
 */
export async function withAcquisitionSeamForTests<R>(
	seam: AcquisitionSeam,
	work: () => Promise<R>,
): Promise<R> {
	const shipped: Readonly<Record<string, string>> = { ...NUMISDATA_ACQUISITION_TARGETS };
	for (const [field, tipo] of Object.entries(seam.targets)) {
		if (tipo === shipped[field]) continue;
		if (getTldFromTipo(tipo)?.startsWith('zz') === true) continue;
		throw new DedaloError('internal.invariant', {
			message: `tool_numisdata_acquisition: the test seam may only name zz scratch tipos ('${field}' = '${tipo}')`,
			coordinates: { field, tipo },
		});
	}
	return await acquisitionSeam.run(seam, () => withHarvestTransportArmedForTests(work));
}

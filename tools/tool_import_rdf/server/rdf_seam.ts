/**
 * tool_import_rdf's TEST SEAM — this file holds nothing else (the seam census,
 * numisdata_acquisition_seam_scope_native, checks its shape): the store, its
 * accessor and the one function that opens it. No other production file names
 * that function; the tool reads the store only through `rdfHarvestDeps`.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { HarvestDeps } from '../../../src/core/harvest/harvest.ts';
import { withHarvestTransportArmedForTests } from '../../../src/core/harvest/transport_arming.ts';

/** What a gate rebinds: the harvesting door's scripted site (HarvestDeps). */
export interface ImportRdfSeam {
	readonly harvest?: HarvestDeps;
}

/**
 * THE SEAM (engineering/OUTBOUND_SPEC.md §3). LIFECYCLE: request-scoped by
 * construction — an AsyncLocalStorage scope opened ONLY by
 * `withImportRdfSeamForTests` around one gate's call; outside it the store is
 * absent and the door gets no deps: the real resolver, pin and socket. Carries
 * no identity.
 */
const importRdfSeam = new AsyncLocalStorage<ImportRdfSeam>();

/** The harvesting door's deps in force (a gate's scripted site), else the real transport. */
export function rdfHarvestDeps(): HarvestDeps | undefined {
	return importRdfSeam.getStore()?.harvest;
}

/**
 * Run `work` with the tool's harvesting transport rebound to `seam.harvest` —
 * TEST ISOLATION ONLY (tool_import_rdf.test.ts and the rdf import gates fake a
 * site). No production file names it: numisdata_acquisition_seam_scope_native S4.
 */
export async function withImportRdfSeamForTests<R>(
	seam: ImportRdfSeam,
	work: () => Promise<R>,
): Promise<R> {
	return await importRdfSeam.run(seam, () => withHarvestTransportArmedForTests(work));
}

/**
 * The harvest transport arming scope (src/core/harvest/transport_arming.ts) and the ONLY
 * production modules that may bind its opener — ONE list, read by both gates that hold it:
 * ssrf_one_guard_tripwire (the import-graph census: every route to the opener — named or renamed
 * import, namespace, re-export, barrel, literal load, require, re-exported const, non-literal
 * load in a file naming the module, the name spelled with no binding) and
 * harvest_transport_arming_native A8. Shrink-only: a fifth opener is a new door into the
 * transport override and needs the review a new seam needs (engineering/OUTBOUND_SPEC.md §3).
 */

export const HARVEST_ARMING_MODULE = 'src/core/harvest/transport_arming.ts';
export const HARVEST_ARMING_DOOR = 'withHarvestTransportArmedForTests';

/** The four test seams that open the scope: the geo services' and the three tools'. */
export const HARVEST_ARMING_BINDERS: readonly string[] = Object.freeze([
	'src/core/geo_services/geo_seams.ts',
	'tools/tool_bibliography_acquisition/server/lib/domain/targets.ts',
	'tools/tool_import_rdf/server/rdf_seam.ts',
	'tools/tool_numisdata_acquisition/server/lib/domain/targets.ts',
]);

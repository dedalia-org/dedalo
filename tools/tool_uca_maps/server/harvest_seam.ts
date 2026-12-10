/**
 * tool_uca_maps's TEST SEAM — this file holds nothing else (the seam census,
 * numisdata_acquisition_seam_scope_native, checks its shape): the store, its
 * accessor and the one function that opens it. No other production file names
 * that function; the tool reads the store only through `ucaMapsHarvestDeps`.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { HarvestDeps } from '../../../src/core/harvest/harvest.ts';

/** What a gate rebinds: the harvesting door's scripted site (HarvestDeps). */
export interface UcaMapsSeam {
	readonly harvest?: HarvestDeps;
}

/**
 * THE SEAM (engineering/OUTBOUND_SPEC.md §3). LIFECYCLE: request-scoped by
 * construction — an AsyncLocalStorage scope opened ONLY by
 * `withUcaMapsSeamForTests` around one gate's call; outside it the store is
 * absent and the door gets no deps: the real resolver, pin and socket. Carries
 * no identity.
 */
const ucaMapsSeam = new AsyncLocalStorage<UcaMapsSeam>();

/** The harvesting door's deps in force (a gate's scripted site), else the real transport. */
export function ucaMapsHarvestDeps(): HarvestDeps | undefined {
	return ucaMapsSeam.getStore()?.harvest;
}

/**
 * Run `work` with the tool's harvesting transport rebound to `seam.harvest` —
 * TEST ISOLATION ONLY. It does not arm the transport (src/core/harvest/transport_arming.ts):
 * the gate arms it itself, so this file is no arming opener.
 */
export async function withUcaMapsSeamForTests<R>(
	seam: UcaMapsSeam,
	work: () => Promise<R>,
): Promise<R> {
	return await ucaMapsSeam.run(seam, work);
}

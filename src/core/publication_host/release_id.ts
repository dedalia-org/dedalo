/**
 * THE PUBLICATION API RELEASE ID GRAMMAR (engineering/PUBLICATION_HOST_SPEC.md §3;
 * WC-2026-11-29-publication-api-unreleased-build) — the ONE engine-side spelling.
 *
 *   verified     `<version>_<digest7>`              digest = the sha256 of the archive the
 *                                                   updater verified (the install stamp);
 *   unreleased   `<version>_<digest7>-unreleased`   digest = the census digest of the API tree
 *                                                   this work system built from (unreleased_build.ts).
 *
 * The two grammars are DISJOINT: the suffix is not hex, so no verified id reads as an
 * unreleased one and no unreleased id reads as verified. A kind is only ever read from the id
 * (releaseKindOfId) — never carried beside it, where it could disagree.
 *
 * The agent spells the union itself (publication/host_agent/src/releases/store.ts RELEASE_ID,
 * zero-dep: it cannot import this file); publication_host_unreleased_build_native holds the
 * two equal. Leaf module: no imports.
 */

export type ReleaseKind = 'verified' | 'unreleased';

/** What marks an id as an unreleased build. Not hex, not a version character. */
export const UNRELEASED_SUFFIX = '-unreleased';

export const VERIFIED_RELEASE_ID = /^\d+(\.\d+){1,3}_[0-9a-f]{7}$/;
export const UNRELEASED_RELEASE_ID = /^\d+(\.\d+){1,3}_[0-9a-f]{7}-unreleased$/;
/** Either kind: what an agent may hold, report or be sent. */
export const ANY_RELEASE_ID = /^\d+(\.\d+){1,3}_[0-9a-f]{7}(-unreleased)?$/;

/** The kind an id spells; null for anything that is not a release id. */
export function releaseKindOfId(id: string | null): ReleaseKind | null {
	if (id === null) return null;
	if (VERIFIED_RELEASE_ID.test(id)) return 'verified';
	return UNRELEASED_RELEASE_ID.test(id) ? 'unreleased' : null;
}

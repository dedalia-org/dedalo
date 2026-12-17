/**
 * COPY SCOPE — where the copy planner's walk may go, judged per path by Rule B's own
 * structure (RCZ-271). The desired set's KEY is always Rule B's generated pattern
 * (media_copy.ts publicFileClassifier → protection.ts ruleBPathPattern); this module only
 * decides which directories the walk visits and which public quality a file or a link
 * counts for, so the planner can walk a whole type folder — and so reach a section's
 * `initial_media_path` files (`image/<initial>/1.5MB/…`, RCY-219) — without listing the
 * master tiers or the soft-delete stores.
 *
 * Its law mirrors Rule B's two gaps, never wider:
 *   - every segment below the type folder: never hidden (`.`), never a master tier, never
 *     `deleted` (protection.ts ruleBRefusedAlternation — the SAME case-classed names);
 *   - BEFORE the public quality (the initial gap): never a quality-position name
 *     (type_folders.ts qualityPositionNames) nor another public quality name, in any case —
 *     a bucket named like the public tier under a private one is that private tier;
 *   - the public quality itself is its exact name (Rule B interpolates it as a literal).
 * A path in scope can still be refused by the classifier (a wrong filename, an extension
 * the hardening 404s); a path out of scope can never be served by Rule B. The lockstep is
 * gated by media_protection_tripwire (every GATE_CASES row Rule B serves is in scope).
 */

import { ruleBRefusedAlternation } from '../../../core/media/protection.ts';
import { qualityPositionNames } from '../../../core/media/type_folders.ts';

/** A path still in the initial gap (no public quality yet): it may lead to one. */
export const IN_INITIAL_GAP = 'in_initial_gap';

/** A path's scope: the public quality it is under, the initial gap, or null (never public). */
export type CopyScope = string | typeof IN_INITIAL_GAP | null;

interface FolderQualities {
	/** The public qualities under this type folder: their name segments, exact case. */
	qualities: { quality: string; rest: string[] }[];
	/** Lower-cased names the initial gap never crosses (quality-position + public names). */
	gapRefused: ReadonlySet<string>;
}

function folderQualities(allowed: readonly string[]): Map<string, FolderQualities> {
	const byFolder = new Map<string, FolderQualities>();
	for (const quality of allowed) {
		const [folder = '', ...rest] = quality.split('/');
		let entry = byFolder.get(folder);
		if (entry === undefined) {
			entry = {
				qualities: [],
				gapRefused: new Set(qualityPositionNames(folder).map((name) => name.toLowerCase())),
			};
			byFolder.set(folder, entry);
		}
		entry.qualities.push({ quality, rest });
		(entry.gapRefused as Set<string>).add((rest[0] ?? '').toLowerCase());
	}
	return byFolder;
}

/** The public quality whose name segments start at `index`, or null. */
function qualityAt(
	segments: readonly string[],
	index: number,
	folder: FolderQualities,
): { quality: string; rest: string[] } | null {
	return (
		folder.qualities.find(({ rest }) => rest.every((name, k) => segments[index + k] === name)) ??
		null
	);
}

/** Where a path stands: under a public quality (and where that quality folder ends), in the gap, or out. */
type Located = { quality: string; folderEnd: number } | typeof IN_INITIAL_GAP | null;

/**
 * A segment no surface serves, at ANY depth (RCZ-271): hidden, a master tier, or `deleted`
 * (the soft-delete and bulk stores — the hardening 404s them everywhere) — Rule B's own
 * case-classed names (protection.ts ruleBRefusedAlternation). THE one compile of them for the
 * copy round (this locator and media_copy.ts's classifier), per judge: the master tiers are
 * config-derived. An anchored literal alternation (ReDoS-exempt with its timing proof).
 */
export function refusedSegmentMatcher(): (segment: string) => boolean {
	const refused = new RegExp(`^(?:${ruleBRefusedAlternation()})$`);
	return (segment) => segment.startsWith('.') || refused.test(segment);
}

function locator(allowed: readonly string[]): (relpath: string) => Located {
	const byFolder = folderQualities(allowed);
	const isRefused = refusedSegmentMatcher();
	return (relpath) => {
		const segments = relpath.split('/');
		const folder = byFolder.get(segments[0] ?? '');
		if (folder === undefined || segments.slice(1).some(isRefused)) return null;
		return locateBelowFolder(segments, folder);
	};
}

/** The quality the segments reach first, or null at a refused gap name, else the gap. */
function locateBelowFolder(segments: readonly string[], folder: FolderQualities): Located {
	for (let index = 1; index < segments.length; index++) {
		const hit = qualityAt(segments, index, folder);
		if (hit !== null) return { quality: hit.quality, folderEnd: index + hit.rest.length };
		if (folder.gapRefused.has((segments[index] as string).toLowerCase())) return null;
	}
	return IN_INITIAL_GAP;
}

/** Compiles the judge for a public quality list (already filtered: no master tier). */
export function copyScopeJudge(allowed: readonly string[]): (relpath: string) => CopyScope {
	const locate = locator(allowed);
	return (relpath) => {
		const where = locate(relpath);
		return where === null || where === IN_INITIAL_GAP ? where : where.quality;
	};
}

/**
 * The QUALITY FOLDER a path sits in — `<type>/<quality>` or, for a section's
 * initial_media_path, `<type>/<initial…>/<quality>` — or null (in the gap, or out of scope).
 * The vanished-tree floor judges each of these on its own (review of RCZ-271): one may be its
 * own volume, and files elsewhere in the type folder never vouch for it.
 */
export function qualityFolderJudge(allowed: readonly string[]): (relpath: string) => string | null {
	const locate = locator(allowed);
	return (relpath) => {
		const where = locate(relpath);
		if (where === null || where === IN_INITIAL_GAP) return null;
		return relpath.split('/').slice(0, where.folderEnd).join('/');
	};
}

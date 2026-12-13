/**
 * WHO MAY RESOLVE A TAG LOCATOR'S GLYPH — the ONE reader-scoped answer behind
 * every door that turns an svg-tag locator into a media path (RCY-063,
 * WC-2026-12-13-svg-glyph-reader-gated).
 *
 * A locator is an address an editor typed into a text; its glyph path is built
 * from the NAMED record's own values (`image_id` stem, `additional_path`
 * folder). Resolving it is therefore a READ of that record, judged exactly like
 * the tag endpoint (RCX-133) and get_tags_info: the section grant, the pair grant
 * on the locator's component, the record scope (`authorizeRecordAccess` read,
 * level 1, section floor 1). Two consumers, one answer:
 *   - the tag endpoint (tag_endpoint.ts — the 302's Location);
 *   - the SERVED text preview (emit.ts servedTextPreview — the list read, the
 *     edit fallback, the indexation grid's untagged fragment).
 * The published cell asks the run's DIFF-C frontier instead (tag_html.ts).
 *
 * FAIL CLOSED: no principal = every locator refused. A door REFUSAL
 * (isRecordDoorRefusal) is `false`; any other throw is a failure — reported,
 * and still `false` (a glyph must never fail the read that carries it).
 */

import { DedaloError, logError, toDedaloError } from '../../errors/index.ts';
import type { TagLocatorAccess, TagLocatorIdentity } from '../../media/tag_locator.ts';
import type { Principal } from '../../security/permissions.ts';

/** Verdicts one access closure keeps (clear-on-overflow, the read's record-cache posture). */
const VERDICT_LIMIT = 8000;

/**
 * The reader's access to tag-locator glyphs, memoized per closure — build ONE
 * per read (its principal is the read's), never at module level.
 */
export function readerTagLocatorAccess(
	principal: Principal | undefined,
	door: string,
): TagLocatorAccess {
	if (principal === undefined) return async () => false;
	const verdicts = new Map<string, Promise<boolean>>();
	return (identity) => {
		const key = `${identity.componentTipo}|${identity.sectionTipo}|${identity.sectionId}`;
		const known = verdicts.get(key);
		if (known !== undefined) return known;
		if (verdicts.size >= VERDICT_LIMIT) verdicts.clear();
		const verdict = mayReadLocatorRecord(principal, identity, door);
		verdicts.set(key, verdict);
		return verdict;
	};
}

/** One record-read judgement of the locator's record + component; every refusal is false. */
async function mayReadLocatorRecord(
	principal: Principal,
	identity: TagLocatorIdentity,
	door: string,
): Promise<boolean> {
	// Dynamic: the security door imports section/** — a static edge from a
	// component module would close an import cycle (import_scc_tripwire).
	const { authorizeRecordAccess, isRecordDoorRefusal } = await import(
		'../../security/write_door.ts'
	);
	try {
		await authorizeRecordAccess(
			principal,
			{
				section_tipo: identity.sectionTipo,
				component_tipo: identity.componentTipo,
				section_id: identity.sectionId,
			},
			{ mode: 'read', level: 1, sectionFloor: 1, door },
		);
		return true;
	} catch (error) {
		if (!isRecordDoorRefusal(error)) reportFailure(error, identity, door);
		return false;
	}
}

/** A non-refusal throw (DB, ontology): the glyph degrades, the operator is told. */
function reportFailure(error: unknown, identity: TagLocatorIdentity, door: string): void {
	const typed = toDedaloError(error);
	logError(
		new DedaloError(typed.code, {
			message: `svg tag glyph access unresolved, src="": ${typed.message}`,
			coordinates: {
				...typed.coordinates,
				door,
				section_tipo: identity.sectionTipo,
				section_id: identity.sectionId,
				component_tipo: identity.componentTipo,
			},
			cause: error,
		}),
		{ subsystem: 'component_text_area' },
	);
}

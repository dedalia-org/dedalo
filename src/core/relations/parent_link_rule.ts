/**
 * THE PARENT-LINK RULE — what every door that ADDS a `component_relation_parent`
 * link `child → P` must judge about P (RCD-21, WC-2026-11-28-update-parent-authz;
 * the save door: WC-2026-11-28-save-parent-link-authz). The home of the rule, so
 * every door that adds a parent link answers it the same way:
 *
 * OPEN (2026-11-28 review — not yet one implementation, nothing gates parity):
 *  - the tree move (ts_object/ts_api.ts authorizeMove / assertNewParentRendersTerm)
 *    still runs its OWN copy of both checks; it must call
 *    requireParentSectionWrite + assertParentRendersChild instead;
 *  - the Time Machine restore doors (apply_value component + section restore,
 *    bulk revert / undo — they bypass save_component) do not ask the rule at all;
 *    each must call assertAddedParentLinksAllowed under its row lock with its
 *    principal, the live key as `before` and the restored key as `after`.
 *
 *  - THE GRANT — level 2 on P's section. Hanging a term under P edits P's
 *    children (the right P's edit form's children component asks), so a reader
 *    of a foreign thesaurus cannot graft a term into it.
 *  - THE RENDER CHECK — a tree must render the child under P. A tree's children
 *    are never stored: `getChildren(P)` searches P's matrix table for locators
 *    written in the parent component RELATED to P's children component
 *    (relations/children.ts findChildHits). So the link is visible exactly when
 *    (1) P's section has a children component whose related parent IS the
 *    component the link is written in, and (2) the child lives in P's matrix
 *    table. Asked of the same functions the read asks. Cross-virtual parents
 *    sharing a table and machinery (one thesaurus under another's term) pass;
 *    a user, a project, a hierarchy registry record — addresses no tree renders
 *    the term under, where it would vanish — are refused.
 *
 * The CYCLE check is not here: it runs at the record-write chokepoint for every
 * writer (relations/parent.ts assertParentLinkKeysAcyclic, ONT-5). EXISTENCE of P
 * is the tree doors' own locked step (ts_api requireLiveParent); the save door
 * keeps the T1-19 law for it (a never-existed address is accepted — imports need
 * forward references, ruling C27; a DELETED one is refused, relation.target_deleted).
 */

import { DedaloError } from '../errors/dedalo_error.ts';
import { getMatrixTableFromTipo } from '../ontology/resolver.ts';
import { addedLocatorTargets } from '../section_record/locator_targets.ts';
import { getPermissions, type Principal, resolvePrincipal } from '../security/permissions.ts';
import { currentPrincipal } from '../security/request_context.ts';
import { getChildrenTipo, getRelatedParentTipo } from './children.ts';

/** One parent link a door is about to add. */
export interface ParentLinkAddition {
	/** The component_relation_parent tipo the link is written in. */
	parentTipo: string;
	/** The child record (the record the link is stored on). */
	childSectionTipo: string;
	childSectionId: number;
	/** The section of the node the child is hung under. */
	parentSectionTipo: string;
}

/** THE GRANT: level 2 on the new parent's section, else `perm.denied`. */
export async function requireParentSectionWrite(
	principal: Principal,
	parentSectionTipo: string,
): Promise<void> {
	if ((await getPermissions(principal, parentSectionTipo, parentSectionTipo)) >= 2) return;
	throw new DedaloError('perm.denied', {
		coordinates: { section_tipo: parentSectionTipo, required_level: 2 },
	});
}

/** THE RENDER CHECK (see the header), else `relation.insert_refused` off_target. */
export async function assertParentRendersChild(
	link: ParentLinkAddition,
	door: string,
): Promise<void> {
	const parentSection = link.parentSectionTipo;
	const childrenTipo = await getChildrenTipo(parentSection);
	const relatedParentTipo =
		childrenTipo === null ? null : await getRelatedParentTipo(childrenTipo, parentSection);
	const renders =
		relatedParentTipo === link.parentTipo &&
		(await getMatrixTableFromTipo(parentSection)) ===
			(await getMatrixTableFromTipo(link.childSectionTipo));
	if (renders) return;
	throw new DedaloError('relation.insert_refused', {
		message: `${door}: no tree renders ${link.childSectionTipo}/${String(link.childSectionId)} (link ${link.parentTipo}) under '${parentSection}' (children ${String(childrenTipo)}, related parent ${String(relatedParentTipo)})`,
		coordinates: {
			tipo: link.parentTipo,
			section_tipo: link.childSectionTipo,
			section_id: link.childSectionId,
		},
		details: { constraint: 'off_target', section_tipo: parentSection },
	});
}

/** What the save door hands the rule: the key as stored and as it will be written. */
export interface ParentKeySave {
	model: string;
	componentTipo: string;
	sectionTipo: string;
	sectionId: number;
	/** The threaded request principal (dispatch, MCP), if any. */
	principal: Principal | undefined;
	/** The user the save is attributed to — judged when no principal exists at all. */
	userId: number;
	/** The key read under the owner row lock, before the change loop. */
	before: readonly unknown[];
	/** Every item the write will leave in the key (atomic appends included). */
	after: readonly unknown[];
}

/** Who the grant judges: the threaded principal, the request's, else the attributed user. */
async function judgeOf(save: ParentKeySave): Promise<Principal> {
	return save.principal ?? currentPrincipal() ?? (await resolvePrincipal(save.userId));
}

/**
 * THE SAVE DOOR'S ENTRY (save_component, in the save transaction, after the
 * owner row lock and before the write): every parent link the save ADDS over the
 * stored key — a KEPT link is never re-judged, so a stored cross-thesaurus link
 * stays editable — passes the grant and the render check. Any other model
 * answers at once. One refusal throws: the save rolls back, nothing written.
 */
export async function assertAddedParentLinksAllowed(save: ParentKeySave): Promise<void> {
	if (save.model !== 'component_relation_parent') return;
	const added = addedLocatorTargets(save.before, save.after);
	if (added.length === 0) return;
	const judge = await judgeOf(save);
	for (const target of added) {
		await requireParentSectionWrite(judge, target.sectionTipo);
		await assertParentRendersChild(
			{
				parentTipo: save.componentTipo,
				childSectionTipo: save.sectionTipo,
				childSectionId: save.sectionId,
				parentSectionTipo: target.sectionTipo,
			},
			'save',
		);
	}
}

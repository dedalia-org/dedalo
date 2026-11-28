/**
 * THE PARENT-LINK RULE — what every door that ADDS a `component_relation_parent`
 * link `child → P` must judge about P (RCD-21, WC-2026-11-28-update-parent-authz;
 * the save door: WC-2026-11-28-save-parent-link-authz). The home of the rule, so
 * every door that adds a parent link answers it the same way:
 *
 * THE DOORS (one implementation — gate test/unit/parent_link_rule_doors_native.test.ts):
 *  - the save door: save_component → {@link assertAddedParentLinksAllowed};
 *  - the tree move: ts_object/ts_api.ts update_parent_data →
 *    {@link requireParentSectionWrite} + {@link assertParentRendersChild};
 *  - the Time Machine restore doors (apply_value component + section restore,
 *    the bulk revert / undo key writes, the undelete — they bypass
 *    save_component) → {@link assertRestoredParentLinksAllowed}, in the
 *    restore's transaction with the live key read under the row lock as
 *    `before` (a birth: nothing) and the restored key as `after`. A stale
 *    history row (before a regraft, a grant change) is judged like a save.
 *    The key writes go through the tool's one judged write
 *    (restore_common.ts persistJudgedRestoredKeys: same target + savePath);
 *  - the record DUPLICATION (section/record/duplicate_record.ts — a birth that
 *    copies the source's parent key) → {@link assertBornParentLinksAllowed},
 *    before anything is written: every copied link is ADDED (an undelete of the
 *    same image is judged the same way). A link the source keeps legitimately
 *    under a parent the duplicating user only reads is NOT inherited by the copy.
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

import { readMatrixKeyForUpdate } from '../db/matrix_write.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { getMatrixTableFromTipo, getModelByTipo } from '../ontology/resolver.ts';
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

// ---------------------------------------------------------------------------
// THE RESTORE DOORS' ENTRY (RCD-21 sibling, WC-2026-11-28-tm-restore-parent-link-rule).
// ---------------------------------------------------------------------------

/** Who a restore door writes as: its threaded principal, else the request's, else the user. */
export interface RestoreJudge {
	principal: Principal | undefined;
	userId: number;
}

/** The record a restore door writes. */
export interface RestoreTarget {
	table: string;
	sectionTipo: string;
	sectionId: number;
}

/** One key a restore door puts back (its save-path item shape; null removes the key). */
export interface RestoredKey {
	column: string;
	key: string;
	value: unknown;
}

/** A stored key value as items (`null`/absent = none, a scalar = one). */
function itemsOf(value: unknown): unknown[] {
	if (value === null || value === undefined) return [];
	return Array.isArray(value) ? value : [value];
}

/** The live key under the row lock (FOR NO KEY UPDATE, the caller's transaction); a birth has none. */
async function liveKeyItems(
	target: RestoreTarget,
	key: string,
	birth: boolean,
): Promise<unknown[]> {
	if (birth) return [];
	const live = await readMatrixKeyForUpdate(
		target.table,
		target.sectionTipo,
		target.sectionId,
		'relation',
		key,
	);
	return live ?? [];
}

/**
 * Every RELATION-column key of a whole-record image (a section snapshot) as
 * restored keys — what a whole-record restore door hands
 * {@link assertRestoredParentLinksAllowed}.
 */
export function restoredRelationKeys(columns: Readonly<Record<string, unknown>>): RestoredKey[] {
	const bag = columns.relation;
	if (bag === null || typeof bag !== 'object' || Array.isArray(bag)) return [];
	return Object.entries(bag).map(([key, value]) => ({ column: 'relation', key, value }));
}

/**
 * THE RESTORE DOORS' ENTRY: every component_relation_parent key a Time Machine
 * restore puts back is judged like a save of it — every link it ADDS over the
 * live key (read under the row lock, so a concurrent writer cannot move it
 * between the judgement and the write) passes the grant and the render check;
 * a kept link is never re-judged. `birth`: the record is absent (an undelete),
 * so every link is added. Runs inside the caller's transaction (the locked read
 * refuses outside one); one refusal throws and the restore rolls back.
 */
export async function assertRestoredParentLinksAllowed(
	judge: RestoreJudge,
	target: RestoreTarget,
	keys: readonly RestoredKey[],
	birth = false,
): Promise<void> {
	for (const item of keys) {
		if (item.column !== 'relation') continue;
		const model = await getModelByTipo(item.key);
		if (model !== 'component_relation_parent') continue;
		await assertAddedParentLinksAllowed({
			model,
			componentTipo: item.key,
			sectionTipo: target.sectionTipo,
			sectionId: target.sectionId,
			principal: judge.principal,
			userId: judge.userId,
			before: await liveKeyItems(target, item.key, birth),
			after: itemsOf(item.value),
		});
	}
}

/**
 * THE BIRTH DOORS' ENTRY (the duplication): every component_relation_parent key
 * of a whole-record image about to be BORN — every link it carries is added, so
 * every link is judged. `target` names the record the image is judged for (the
 * duplication names its SOURCE: the clone has no id before the insert, and the
 * judgement must run before anything — re-minted frame targets included — is
 * written). No row read, no transaction needed.
 */
export async function assertBornParentLinksAllowed(
	judge: RestoreJudge,
	target: RestoreTarget,
	columns: Readonly<Record<string, unknown>>,
): Promise<void> {
	await assertRestoredParentLinksAllowed(judge, target, restoredRelationKeys(columns), true);
}

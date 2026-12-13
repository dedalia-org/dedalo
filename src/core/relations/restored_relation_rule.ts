/**
 * THE RESTORE DOORS' RELATION RULE — the ONE entry every Time Machine restore
 * write asks before it puts a relation key back (RCD-21 sibling + RCY-073).
 * The restores bypass save_component and the relation insert door, so each
 * relation-insert law that judges what a write ADDS must be asked here, or a
 * stale history row re-adds what no save may add today:
 *
 *  - THE PARENT-LINK RULE (relations/parent_link_rule.ts
 *    assertAddedParentLinksAllowed): every component_relation_parent link added
 *    passes the grant on the parent's section and the render check
 *    (WC-2026-11-28-tm-restore-parent-link-rule);
 *  - THE ADDED-RELATION-LOCATORS RULE (security/added_relation_locators.ts
 *    assertAddedRelationLocatorsAllowed): a projects-filter locator added
 *    (component_filter on a record, dd170 on a user) names a project the actor
 *    is a member of; a dd654 preset owner added names the writer
 *    (WC-2026-12-13-tm-restore-added-locators).
 *
 * Both diff the RESTORED key (`after`) against the LIVE key read under the row
 * lock, in the restore's transaction (`before`; a birth — the undelete — has
 * none, so every locator is added). A KEPT locator is never judged. One refusal
 * throws: the restore rolls back, nothing written.
 *
 * THE DOORS (gate test/unit/parent_link_rule_doors_native.test.ts leg G — the
 * wiring census counts THIS entry): apply_value component + section restore,
 * the undelete (restoreAbsentSectionRow), the bulk revert unit, the composed
 * unit, the wiped key write. The dataframe slot write is fenced to
 * component_dataframe keys (neither rule scopes one). Outcome gates:
 * parent_link_rule_doors_native (parent links), tm_restore_added_locators_native
 * (projects / dd170).
 *
 * THE BIRTH FORM ({@link assertBornRelationKeysAllowed}): the record
 * DUPLICATION — a birth that copies the source's bags — asks BOTH rules on every
 * relation key it copies, every locator added (owner ruling 2026-12-13, "same
 * rule": a duplicate cannot hand a record to a project its author is not a
 * member of, nor carry another user's preset ownership;
 * WC-2026-12-13-tm-restore-added-locators). Gate: tm_restore_added_locators_native F.
 */

import { readMatrixKeyForUpdate } from '../db/matrix_write.ts';
import { getModelByTipo } from '../ontology/resolver.ts';
import {
	addedLocatorRuleApplies,
	assertAddedRelationLocatorsAllowed,
} from '../security/added_relation_locators.ts';
import { currentPrincipal } from '../security/request_context.ts';
import {
	assertAddedParentLinksAllowed,
	type RestoredKey,
	type RestoreJudge,
	type RestoreTarget,
	relationKeyItems,
	restoredRelationKeys,
} from './parent_link_rule.ts';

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
 * One restored relation key judged by both rules. A key neither rule scopes
 * returns before the locked read (a whole-record image's other bags cost
 * nothing).
 */
async function judgeRestoredRelationKey(
	judge: RestoreJudge,
	target: RestoreTarget,
	item: RestoredKey,
	birth: boolean,
	door: string,
): Promise<void> {
	const model = (await getModelByTipo(item.key)) ?? '';
	const host = {
		componentTipo: item.key,
		hostSectionTipo: target.sectionTipo,
		model,
		actor: judge.principal ?? currentPrincipal(),
		attributedUserId: judge.userId,
	};
	const parentKey = model === 'component_relation_parent';
	if (!parentKey && !(await addedLocatorRuleApplies(host))) return;
	const before = await liveKeyItems(target, item.key, birth);
	const after = relationKeyItems(item.value);
	await assertAddedParentLinksAllowed({
		model,
		componentTipo: item.key,
		sectionTipo: target.sectionTipo,
		sectionId: target.sectionId,
		principal: judge.principal,
		userId: judge.userId,
		before,
		after,
	});
	await assertAddedRelationLocatorsAllowed({
		...host,
		before,
		after,
		door,
		hostSectionId: target.sectionId,
	});
}

/**
 * THE ENTRY (see the header): every RELATION key a restore puts back, judged by
 * the parent-link rule and the added-relation-locators rule. `birth`: the record
 * is absent (an undelete) — every locator is added. Runs inside the caller's
 * transaction (the locked read refuses outside one).
 */
export async function assertRestoredRelationKeysAllowed(
	judge: RestoreJudge,
	target: RestoreTarget,
	keys: readonly RestoredKey[],
	birth = false,
): Promise<void> {
	for (const item of keys) {
		if (item.column !== 'relation') continue;
		await judgeRestoredRelationKey(judge, target, item, birth, 'tm_restore');
	}
}

/**
 * THE BIRTH FORM (the duplication): every relation key of a whole-record image
 * about to be BORN, judged by both rules — every locator it carries is added,
 * so every one is judged. `target` names the record the image is judged for
 * (the duplication names its SOURCE: the clone has no id before the insert,
 * and the judgement must run before anything — re-minted frame targets
 * included — is written). No row read, no transaction needed.
 */
export async function assertBornRelationKeysAllowed(
	judge: RestoreJudge,
	target: RestoreTarget,
	columns: Readonly<Record<string, unknown>>,
	door: string,
): Promise<void> {
	for (const item of restoredRelationKeys(columns)) {
		await judgeRestoredRelationKey(judge, target, item, true, door);
	}
}

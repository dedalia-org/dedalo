/**
 * THE RECORD-DELETE DOOR (RCD-05, WC-2026-11-28-record-delete-one-door) — the
 * ONE orchestration every caller that deletes NAMED, ALREADY-AUTHORIZED records
 * goes through: the human API (`dd_core_api.delete`) and the MCP / agent tool
 * (`dedalo_delete_record`, also the change-plan apply path, which runs it
 * through runTool).
 *
 * WHAT WAS WRONG: the orchestration lived inline in dd_core_api, so the MCP
 * door called the bare `deleteSectionRecord` engine and skipped all of it —
 * a NON-ADMIN holding level 2 on hierarchy1 / ontology35 deleted a registry
 * record with no teardown (dd_ontology nodes, `<tld>0` and its thesaurus
 * records left dangling) and with no protected / shared-TLD refusal; a tree
 * parent was deleted with its children orphaned; no Activity DELETE row.
 *
 * WHAT IT DOES, in order (unchanged from the human door it was lifted from):
 *  1. REGISTRY CASCADE — a `delete_record` on an ONTOLOGY_MAIN_SECTIONS record
 *     is a TLD uninstall: GLOBAL ADMIN only (`perm.denied` otherwise), every
 *     target's cascade admitted before the first write (protected TLD, or a TLD
 *     another registry record declares → `ontology.teardown_refused`), all
 *     targets in ONE `deleteOntologyMains` transaction (a failure at any target
 *     rolls every target back). Nothing else of this door runs on it. Inside an
 *     agent/MCP write-section scope the cascade's whole footprint (caller section,
 *     ontology35, `<tld>0`) must be listed (`perm.section_not_writable`, RCD-30).
 *  2. CHILDREN REFUSAL (PHP sections::delete :535-593) — a `delete_record` on a
 *     tree parent with children is SKIPPED (returned in `notDeleted`) unless
 *     the caller accepted orphaning (`deleteWithChildren`).
 *  3. the engine (`deleteSectionRecord` / `deleteSectionData`), an Activity
 *     DELETE row per deleted record, then security-cache invalidation and the
 *     account REVOCATION seam (P1-4, SEC-08) for whatever was deleted.
 *
 * AUTHORIZATION IS THE CALLER'S: every target must already have passed the
 * caller's record door (level 2 + scope, `authorizeSectionRecord`, or the
 * TM-note creator admission). This door adds only the registry rule above,
 * which no level grant can satisfy.
 */

import { DedaloError } from '../../errors/dedalo_error.ts';
import type { Principal } from '../../security/permissions.ts';

export type RecordDeleteMode = 'delete_record' | 'delete_data';

export interface RecordDeleteRequest {
	readonly principal: Principal;
	readonly sectionTipo: string;
	/** Record ids the caller's door already authorized. */
	readonly targets: readonly number[];
	readonly mode: RecordDeleteMode;
	/** The caller accepted orphaning a tree parent's children (PHP :1214). */
	readonly deleteWithChildren: boolean;
	/** The request's client IP for the Activity row (null/undefined → 'unknown'). */
	readonly clientIp: string | null | undefined;
	/** The label the revocation seam logs a deleted account under. */
	readonly revocationReason: string;
}

export interface RecordDeleteOutcome {
	/** Records the engine removed (or emptied, in delete_data mode). */
	readonly deleted: number[];
	/** Tree parents kept because they still have children. */
	readonly notDeleted: number[];
}

/** Delete the caller-authorized targets through the one orchestration (see the header). */
export async function deleteRecordsThroughDoor(
	request: RecordDeleteRequest,
): Promise<RecordDeleteOutcome> {
	if (await isRegistryCascade(request)) {
		return { deleted: await cascadeRegistryRecords(request), notDeleted: [] };
	}
	const childrenTipo = await childrenGuardTipo(request);
	const deleted: number[] = [];
	const notDeleted: number[] = [];
	for (const targetId of request.targets) {
		if (await keptForChildren(request.sectionTipo, targetId, childrenTipo)) {
			notDeleted.push(targetId);
			continue;
		}
		deleted.push(...(await deleteOneAndAudit(request, targetId)));
	}
	await afterDeletes(request, deleted);
	return { deleted, notDeleted };
}

/** Step 1's question: a registry-record removal (a TLD uninstall)? */
async function isRegistryCascade(request: RecordDeleteRequest): Promise<boolean> {
	if (request.mode !== 'delete_record') return false;
	const { ONTOLOGY_MAIN_SECTIONS } = await import('../../ontology/ontology_delete.ts');
	return ONTOLOGY_MAIN_SECTIONS.has(request.sectionTipo);
}

/**
 * Step 1: the TLD-uninstall cascade — global admin only (the structural blast
 * radius), every target admitted BEFORE the first write and all of them in one
 * transaction, so a multi-delete refuses or fails whole instead of
 * half-uninstalling (WC-2026-11-10-hierarchy-rebuild-ownership; RCD-44).
 */
async function cascadeRegistryRecords(request: RecordDeleteRequest): Promise<number[]> {
	const { principal, sectionTipo, targets } = request;
	if (!principal.isGlobalAdmin) {
		throw new DedaloError('perm.denied', {
			message: 'delete: ontology-main cascade requires global admin',
			coordinates: { section_tipo: sectionTipo, operation: 'delete_ontology_main' },
		});
	}
	const { deleteOntologyMains } = await import('../../ontology/ontology_delete.ts');
	const { deleteSectionRecord } = await import('./delete_record.ts');
	// ONE transaction for every target (RCD-44): all rows locked and every target
	// admitted before the first write, so a failure at target K rolls 1..K-1 back.
	const cascade = await deleteOntologyMains(sectionTipo, targets, (st, id) =>
		deleteSectionRecord(st, id, principal.userId),
	);
	if (!cascade.ok) {
		throw new DedaloError('record.delete_failed', {
			message: `delete: ontology cascade failed (${cascade.errors.join('; ')})`,
			coordinates: { section_tipo: sectionTipo, section_id: targets.join(',') },
		});
	}
	return [...new Set(targets)];
}

/**
 * Step 2's component: the section's component_relation_children tipo, resolved
 * ONCE (PHP get_children_tipo) — null when the guard does not apply (accepted
 * orphaning, delete_data mode, or a section with no children component).
 */
async function childrenGuardTipo(request: RecordDeleteRequest): Promise<string | null> {
	if (request.deleteWithChildren || request.mode !== 'delete_record') return null;
	const { getChildrenTipo } = await import('../../relations/children.ts');
	return getChildrenTipo(request.sectionTipo);
}

/**
 * Step 2: PHP reads component_relation_children->get_data() — the COMPUTED
 * inverse getChildren(), never a stored value (:574-593). A parent with
 * children is skipped: not deleted and not audited.
 */
async function keptForChildren(
	sectionTipo: string,
	targetId: number,
	childrenTipo: string | null,
): Promise<boolean> {
	if (childrenTipo === null) return false;
	const { getChildren } = await import('../../relations/children.ts');
	const children = await getChildren(targetId, sectionTipo, childrenTipo);
	if (children.length === 0) return false;
	const childIds = children.map((child) => child.section_id).join(',');
	console.warn(
		`[delete] skipped record deletion because it has children : ${targetId} [${childIds}]`,
	);
	return true;
}

/** Step 3: the engine, then the Activity DELETE row (PHP code 4) when it removed something. */
async function deleteOneAndAudit(
	request: RecordDeleteRequest,
	targetId: number,
): Promise<number[]> {
	const { deleteSectionRecord, deleteSectionData } = await import('./delete_record.ts');
	const { principal, sectionTipo, mode } = request;
	const outcome =
		mode === 'delete_record'
			? await deleteSectionRecord(sectionTipo, targetId, principal.userId)
			: await deleteSectionData(sectionTipo, targetId, principal.userId);
	if (outcome.deleted.length > 0) await logDeleteActivity(request, targetId);
	return outcome.deleted;
}

/**
 * The Activity DELETE row. PHP QUIRK mirrored: the delete_data logger
 * hardcodes delete_mode 'delete_record' too.
 */
async function logDeleteActivity(request: RecordDeleteRequest, targetId: number): Promise<void> {
	const { logActivity, hostFromClientIp } = await import('../../api/handlers/activity_log.ts');
	const { getMatrixTableFromTipo } = await import('../../ontology/resolver.ts');
	const { sectionTipo, mode } = request;
	await logActivity({
		what: 'DELETE',
		tipo: sectionTipo,
		userId: request.principal.userId,
		host: hostFromClientIp(request.clientIp),
		data: {
			msg:
				mode === 'delete_record'
					? 'DEBUG INFO section_record::delete Deleted section record and its own references. Full deleted record'
					: 'Empty section record and children data',
			tipo: sectionTipo,
			table: (await getMatrixTableFromTipo(sectionTipo)) ?? 'matrix',
			section_id: targetId,
			delete_mode: 'delete_record',
			section_tipo: sectionTipo,
		},
	});
}

/**
 * Step 3's tail: deleting a user or profile record can change grants in ways a
 * per-component save never sees (drop the security caches), and dropping caches
 * is not revocation — a deleted account's sessions, media marker and recovery
 * codes end here. `delete_data` counts too: it empties dd133, the same "this
 * account is over" transition. A no-op for every non-users section.
 */
async function afterDeletes(
	request: RecordDeleteRequest,
	deleted: readonly number[],
): Promise<void> {
	if (deleted.length === 0) return;
	const { invalidateSecurityCachesForSection } = await import('../../security/permissions.ts');
	invalidateSecurityCachesForSection(request.sectionTipo);
	const { revokeDeletedAccountAccess } = await import('../../security/revocation.ts');
	for (const deletedId of deleted) {
		revokeDeletedAccountAccess(request.sectionTipo, deletedId, request.revocationReason);
	}
}

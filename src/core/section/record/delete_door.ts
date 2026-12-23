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
 *     the caller accepted orphaning (`deleteWithChildren`). Asked INSIDE the
 *     engine's transaction, behind its `FOR UPDATE` on the target (the engine's
 *     locked `precondition`, RCX-307): a save linking a child takes `FOR KEY
 *     SHARE` on the parent, so it either committed first (and is seen) or waits
 *     for the delete. Asked before the lock, a child linked in the window was
 *     stripped by the inverse-reference sweep and orphaned silently.
 *  3. the engine (`deleteSectionRecord` / `deleteSectionData`), then an
 *     Activity DELETE row per deleted record. The security-cache invalidation
 *     and the account REVOCATION seam (P1-4, SEC-08) are the ENGINE'S, inside
 *     each record's own transaction (security/revocation.ts reactToRecordDelete
 *     — RCY-044): run here after the whole target loop, a throw at target K
 *     left targets 1..K-1 deleted with their sessions and media marker alive.
 *     This door hands the engine its `revocationReason`.
 *
 * AUTHORIZATION IS THE CALLER'S: every target must already have passed the
 * caller's record door (level 2 + scope, `authorizeSectionRecord`, or the
 * TM-note creator admission). This door adds the two rules no level grant can
 * satisfy, for both modes: the registry rule above, and the RANK GUARD — an
 * account that outranks the caller is refused (`perm.denied`) before any target
 * is touched (WC-2026-12-22-account-rank-guard-delete).
 *
 * A DOOR THAT DELETES UNDER A RUN (the bulk revert's D2 delete of a born record,
 * RCX-143) passes `engine`: the run id (the role-4 twin) and its own locked
 * precondition, evaluated after the children refusal behind the same lock; its
 * refusal comes back in `refused`. Such a door never uninstalls a TLD: on a
 * registry section every target is refused `registry_record` — the cascade is
 * an operator's act, never a revert's side effect. Direct engine callers are
 * censused: test/unit/delete_door_census_native.test.ts.
 */

import { withUnansweredTargets } from '../../diffusion_bridge/unanswered_targets.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import { accountOutranksWriter, type Principal } from '../../security/permissions.ts';
import type { DeleteRecordOptions } from './delete_record.ts';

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
	/** A door deleting under a run / its own locked precondition (see the header). */
	readonly engine?: Readonly<Pick<DeleteRecordOptions, 'bulkProcessId' | 'precondition'>>;
}

export interface RecordDeleteOutcome {
	/** Records the engine removed (or emptied, in delete_data mode). */
	readonly deleted: number[];
	/** Tree parents kept because they still have children. */
	readonly notDeleted: number[];
	/** Targets the caller's `engine.precondition` (or the registry rule) refused, with the reason. */
	readonly refused: ReadonlyMap<number, string>;
}

/** The children refusal's reason, as the locked precondition answers it. */
const HAS_CHILDREN = 'has_children';
/** A run-scoped door never uninstalls a TLD (see the header). */
export const REGISTRY_RECORD_REFUSAL = 'registry_record';

/** Delete the caller-authorized targets through the one orchestration (see the header). */
export async function deleteRecordsThroughDoor(
	request: RecordDeleteRequest,
): Promise<RecordDeleteOutcome> {
	assertEngineOptionsApply(request);
	await assertNoAccountOutranks(request);
	if (await isRegistryCascade(request)) {
		if (request.engine !== undefined) {
			const refused = new Map(request.targets.map((id) => [id, REGISTRY_RECORD_REFUSAL]));
			return { deleted: [], notDeleted: [], refused };
		}
		return { deleted: await cascadeRegistryRecords(request), notDeleted: [], refused: new Map() };
	}
	const childrenTipo = await childrenGuardTipo(request);
	// a publication server that does not answer is asked once, not once per record (RDA-794)
	return withUnansweredTargets(() => deleteEachTarget(request, childrenTipo));
}

/** The request's targets, one after another through the engine. */
async function deleteEachTarget(
	request: RecordDeleteRequest,
	childrenTipo: string | null,
): Promise<RecordDeleteOutcome> {
	const deleted: number[] = [];
	const notDeleted: number[] = [];
	const refused = new Map<number, string>();
	for (const targetId of request.targets) {
		const outcome = await deleteOneAndAudit(request, targetId, childrenTipo);
		if (outcome.refused === HAS_CHILDREN) notDeleted.push(targetId);
		else if (outcome.refused !== undefined) refused.set(targetId, outcome.refused);
		deleted.push(...outcome.deleted);
	}
	return { deleted, notDeleted, refused };
}

/**
 * `engine.precondition` is honoured by the record delete only — the data wipe
 * takes no lock-bound precondition, and a check silently skipped is worse than
 * none.
 */
function assertEngineOptionsApply(request: RecordDeleteRequest): void {
	if (request.engine?.precondition === undefined || request.mode === 'delete_record') return;
	throw new DedaloError('internal.invariant', {
		message: `delete: a locked precondition applies to 'delete_record' only, not '${request.mode}'`,
		coordinates: { section_tipo: request.sectionTipo },
	});
}

/**
 * THE RANK GUARD on a whole account (permissions.ts accountOutranksWriter): a
 * writer who may not even deactivate an account that outranks them may not
 * remove or empty it. Every target is judged before the first write.
 */
async function assertNoAccountOutranks(request: RecordDeleteRequest): Promise<void> {
	for (const targetId of request.targets) {
		if (!(await accountOutranksWriter(request.principal, request.sectionTipo, targetId))) continue;
		throw new DedaloError('perm.denied', {
			message: `delete: the account ${request.sectionTipo}/${targetId} outranks the writer`,
			coordinates: {
				section_tipo: request.sectionTipo,
				section_id: targetId,
				operation: request.mode,
			},
		});
	}
}

/** Step 1's question: a registry-record removal (a TLD uninstall)? */
async function isRegistryCascade(request: RecordDeleteRequest): Promise<boolean> {
	const { ONTOLOGY_MAIN_SECTIONS } = await import('../../ontology/ontology_delete.ts');
	if (!ONTOLOGY_MAIN_SECTIONS.has(request.sectionTipo)) return false;
	// SEC7-016 / SEC7-023: delete_data on ontology-main sections (hierarchy1 /
	// ontology35) would wipe registry metadata without cascading or checking
	// global-admin + sole-declarer ownership guards. Refuse outright.
	if (request.mode !== 'delete_record') {
		if (!request.principal.isGlobalAdmin) {
			throw new DedaloError('perm.denied', {
				message: 'delete: ontology-main delete_data requires global admin and is disabled',
				coordinates: { section_tipo: request.sectionTipo, operation: 'delete_data_ontology_main' },
			});
		}
		throw new DedaloError('request.invalid_options', {
			message: 'delete: delete_data is not allowed on ontology-main sections; use delete_record',
			publicMessage: 'delete_data is not allowed on ontology registry sections; use delete_record',
			coordinates: { section_tipo: request.sectionTipo, operation: 'delete_data_ontology_main' },
		});
	}
	return true;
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
 * Step 2 as the engine's LOCKED precondition (RCX-307): PHP reads
 * component_relation_children->get_data() — the COMPUTED inverse getChildren(),
 * never a stored value (:574-593) — here read inside the delete's transaction,
 * behind its FOR UPDATE on the parent. A parent with children is skipped: not
 * deleted and not audited. Then the caller's own precondition, same lock.
 */
function lockedPrecondition(
	request: RecordDeleteRequest,
	targetId: number,
	childrenTipo: string | null,
): DeleteRecordOptions['precondition'] {
	const own = request.engine?.precondition;
	if (childrenTipo === null) return own;
	return async (snapshot) => {
		const { getChildren } = await import('../../relations/children.ts');
		const children = await getChildren(targetId, request.sectionTipo, childrenTipo);
		if (children.length > 0) {
			const childIds = children.map((child) => child.section_id).join(',');
			console.warn(
				`[delete] skipped record deletion because it has children : ${targetId} [${childIds}]`,
			);
			return HAS_CHILDREN;
		}
		return (await own?.(snapshot)) ?? null;
	};
}

/** Step 3: the engine, then the Activity DELETE row (PHP code 4) when it removed something. */
async function deleteOneAndAudit(
	request: RecordDeleteRequest,
	targetId: number,
	childrenTipo: string | null,
): Promise<{ deleted: number[]; refused?: string }> {
	const { deleteSectionRecord, deleteSectionData } = await import('./delete_record.ts');
	const { principal, sectionTipo, mode } = request;
	const options: DeleteRecordOptions = {
		bulkProcessId: request.engine?.bulkProcessId,
		precondition: lockedPrecondition(request, targetId, childrenTipo),
		revocationReason: request.revocationReason,
	};
	const outcome =
		mode === 'delete_record'
			? await deleteSectionRecord(sectionTipo, targetId, principal.userId, undefined, options)
			: await deleteSectionData(sectionTipo, targetId, principal.userId, undefined, {
					bulkProcessId: options.bulkProcessId,
					revocationReason: request.revocationReason,
				});
	if (outcome.deleted.length > 0) await logDeleteActivity(request, targetId);
	return { deleted: outcome.deleted, refused: outcome.refused };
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

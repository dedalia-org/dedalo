/**
 * Ontology TLD teardown (PHP ontology::delete_main → delete_ontology).
 *
 * TWO callers want TWO different blast radii, and conflating them deleted the
 * wrong record:
 *
 *  - `deleteOntologyByTld` — uninstall a TLD's ONTOLOGY and nothing else:
 *      1. every dd_ontology node with that tld (ontology_state retractOntology);
 *      2. the ontology_main registry row resolved FROM THE TLD (PHP
 *         get_ontology_main_from_tld) — NOT the caller's record;
 *      3. every node record of the '{tld}0' section (per-record delete pipeline
 *         — TM snapshots included). Unresolvable '{tld}0' sections no-op.
 *    This is what tool_hierarchy's `force_to_create` needs: rebuild the virtual
 *    sections while the hierarchy1 record that DESCRIBES them stays put.
 *
 *  - `deleteOntologyMain` — the above, PLUS the caller's own registry record.
 *    This is the "user deletes a hierarchy1/ontology35 record" cascade
 *    (dd_core_api delete), where removing the record IS the point.
 *
 *  - `deleteOwnedHierarchyOntology` — the same teardown for tool_hierarchy's
 *    force rebuild, taking ONLY the classification verdict hierarchy_state.ts
 *    produced for an owned case 1 hierarchy, inside the rebuild's transaction.
 *    rebuildHierarchy never calls the unchecked `deleteOntologyByTld`.
 *
 * SAFETY: the tld is validated via safeTld (PHP safe_tld, /^[a-z]{2,}$/) and
 * the dd_ontology purge is strictly parameterized on it — nothing outside the
 * tld can match. Empty or unsafe tld → refuse (never guess).
 *
 * OWNERSHIP (HIER-REBUILD, WC-2026-11-10-hierarchy-rebuild-ownership): the TLD
 * comes from a registry row's EDITABLE hierarchy6. So every door refuses a
 * protected TLD (core + `test`) at the primitive itself — defence in depth —
 * and the record-delete cascade also refuses while another record of the same
 * registry declares the TLD (owner decision D3 a: no cascade, no record
 * delete). Refusals are `ontology.teardown_refused` + `reason`, before any
 * write. `deleteOntologyByTld` importers are allowlisted
 * (ontology_single_writer_tripwire): this module and the suite's test_data.
 *
 * ATOMICITY (RCD-44, WC-2026-11-28-registry-delete-cascade-atomic): the
 * record-delete cascade (`deleteOntologyMain`) is ONE transaction in the
 * ONE global lock order (hierarchy1 row → `<tld>0` rows → ontology35 rows →
 * projection lock; an ontology35 caller's own row is locked among the
 * ontology35 ones, AFTER the `<tld>0` rows — its tld read under the lock) — so a
 * failure anywhere rolls the whole uninstall back instead of leaving nodes
 * gone, records half deleted and the registry record still present. A
 * MULTI-TARGET delete (`deleteOntologyMains`, the door's only entry) is the
 * same ONE transaction for every target: all targets' rows locked (registry
 * rows ascending id, then per tld ascending) and every target admitted before
 * the first write, then the projection locks — a failure at target K rolls
 * targets 1..K-1 back too (WC-2026-11-28-registry-delete-multi-target-atomic). RESIDUAL
 * (shared with rebuildHierarchy, B3): delete_record's post-transaction media
 * move / unpublish settle are not undone by a rollback; ontology node records
 * carry neither today.
 *
 * WRITE SCOPE (RCD-30 residual, WC-2026-11-28-mcp-write-scope-children addendum):
 * inside an agent/MCP write-section scope the cascade's footprint is asserted
 * AS DECLARED, not as found — the caller section before any lock, then per
 * admitted target ontology35 and `<tld>0` (the dd_ontology nodes are that
 * section's projection) before its teardown rows are locked, re-asserted under
 * the locks. A scope missing any of them never uninstalls a TLD, whether or not
 * rows exist there. Outside a scope nothing changes.
 */

import { lockOntologyProjection } from '../db/dd_ontology.ts';
import { isInTransaction, sql, withTransaction } from '../db/postgres.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { assertSectionInWriteScope } from '../security/write_section_scope.ts';
import { clearOntologyDerivedCaches } from './cache_invalidation.ts';
import { retractOntology } from './ontology_state.ts';
import { HIERARCHY_TLD, hierarchyTldEqualsSql, ONTOLOGY_MAIN_SECTION } from './ontology_tipos.ts';
import { getMatrixTableFromTipo } from './resolver.ts';
import {
	anotherRegistryRowDeclaresTld,
	isProtectedTld,
	teardownRefused,
} from './teardown_scope.ts';
import { hierarchyTld, mapTldToTargetSectionTipo, safeTld } from './tld.ts';

/** Registry sections whose record deletion cascades (PHP sections::delete). */
export const ONTOLOGY_MAIN_SECTIONS: ReadonlySet<string> = new Set(['hierarchy1', 'ontology35']);

export interface OntologyDeleteOutcome {
	/** INTERNAL outcome discriminator (never a wire body). */
	ok: boolean;
	deletedNodes: number;
	deletedRecords: number;
	errors: string[];
}

/** A teardown that has not run yet (filled in by tearDownTld). */
function emptyOutcome(): OntologyDeleteOutcome {
	return { ok: false, deletedNodes: 0, deletedRecords: 0, errors: [] };
}

/** The caller's per-record delete (injected to avoid a module cycle with delete_record.ts). */
export type DeleteRecordFn = (sectionTipo: string, sectionId: number) => Promise<unknown>;

/** A registry record excluded from the by-tld sweep (its caller deletes it itself). */
interface RegistryRef {
	sectionTipo: string;
	sectionId: number;
}

/**
 * The TLD a registry record (hierarchy1 / ontology35) declares in hierarchy6.
 * Null when the record or its tld is missing/unsafe — the caller must refuse.
 */
export async function tldFromRegistryRecord(
	sectionTipo: string,
	sectionId: number,
): Promise<string | null> {
	return readRegistryTld(sectionTipo, sectionId, '');
}

/** A registry-row read: unlocked ('') or row-locked (the cascade deletes that row). */
type LockClause = '' | 'FOR UPDATE';

/** The registry record's tld, read with `lockClause` ('' or row-locked). */
async function readRegistryTld(
	sectionTipo: string,
	sectionId: number,
	lockClause: LockClause,
): Promise<string | null> {
	const table = await getMatrixTableFromTipo(sectionTipo);
	if (table === null) return null;
	const rows = (await sql.unsafe(
		`SELECT string->'${HIERARCHY_TLD}'->0->>'value' AS tld FROM "${table}"
		 WHERE section_tipo = $1 AND section_id = $2 ${lockClause}`,
		[sectionTipo, sectionId],
	)) as { tld: string | null }[];
	return hierarchyTld(rows[0]?.tld);
}

/**
 * The ROW locks of everything a tld teardown deletes — every `<tld>0` record
 * (section_id order), then the tld's ontology35 row(s) — taken BEFORE the
 * projection lock: the ordinary record delete takes its row lock first and the
 * projection lock second (delete_record → projectOntologyRecordLifecycle), so a
 * teardown must take them in the same order or the two deadlock (B1). The
 * same order as hierarchy_state.ts lockTeardownRows (the rebuild). A caller
 * holding an ontology35 row BEFORE this call breaks the order (40P01 with a
 * rebuild): lockCallerAndTeardownRows never does.
 */
export async function lockTldTeardownRows(tld: string): Promise<void> {
	const nodesSection = mapTldToTargetSectionTipo(tld);
	const nodesTable = await getMatrixTableFromTipo(nodesSection);
	if (nodesTable !== null) {
		await sql.unsafe(
			`SELECT section_id FROM "${nodesTable}" WHERE section_tipo = $1 ORDER BY section_id FOR UPDATE`,
			[nodesSection],
		);
	}
	await ontologyMainIds(tld, 'FOR UPDATE');
}

/** EVERY ontology35 row declaring `tld`, lowest id first (an installation may hold two, RDA-360). */
async function ontologyMainIds(tld: string, lockClause: LockClause): Promise<number[]> {
	const table = await getMatrixTableFromTipo(ONTOLOGY_MAIN_SECTION);
	if (table === null) return [];
	const rows = (await sql.unsafe(
		`SELECT section_id FROM "${table}"
		 WHERE section_tipo = $1 AND ${hierarchyTldEqualsSql('$2')} ORDER BY section_id ${lockClause}`,
		[ONTOLOGY_MAIN_SECTION, tld],
	)) as { section_id: unknown }[];
	return rows.map((row) => Number(row.section_id));
}

/**
 * Uninstall a TLD's ontology WITHOUT touching the registry record that describes
 * it. `skip` names a registry record the caller deletes itself (so the
 * ontology_main sweep does not delete it twice when the caller IS the
 * ontology_main record).
 */
export async function deleteOntologyByTld(
	tld: string,
	deleteRecord: DeleteRecordFn,
	skip?: RegistryRef,
): Promise<OntologyDeleteOutcome> {
	const outcome = emptyOutcome();

	const safe = safeTld(tld.trim().toLowerCase());
	if (safe === null) {
		outcome.errors.push(`empty or unsafe tld '${tld}' — cascade refused`);
		return outcome;
	}
	// The primitive never accepts a protected TLD, whoever calls it.
	if (isProtectedTld(safe)) {
		throw teardownRefused(safe, 'core', {
			detail: 'a core (or the suite test) TLD is never torn down by a registry door',
		});
	}
	return tearDownTld(safe, deleteRecord, outcome, skip);
}

/**
 * The force-rebuild teardown (hierarchy_state.ts rebuildHierarchy): the whole
 * TLD, from scratch (owner decision D10), for a hierarchy the classification
 * found OWNED. Runs inside the rebuild's transaction (its re-provisioning
 * shares it, so a failed provision rolls this back) — refused outside one.
 */
export async function deleteOwnedHierarchyOntology(
	owned: { readonly owned: true; readonly tld: string },
	deleteRecord: DeleteRecordFn,
): Promise<OntologyDeleteOutcome> {
	if (!isInTransaction()) {
		throw new DedaloError('internal.invariant', {
			message:
				'deleteOwnedHierarchyOntology: called outside a transaction (the rebuild must roll its teardown back on a failed provision)',
			coordinates: { tld: owned.tld },
		});
	}
	const safe = safeTld(owned.tld);
	if (owned.owned !== true || safe === null || isProtectedTld(safe)) {
		throw teardownRefused(owned.tld, 'core', {
			detail: 'the owned-teardown door was handed a protected or unsafe TLD',
		});
	}
	return tearDownTld(safe, deleteRecord, emptyOutcome());
}

/** The teardown body shared by both doors (the tld is safe and not protected). */
async function tearDownTld(
	safe: string,
	deleteRecord: DeleteRecordFn,
	outcome: OntologyDeleteOutcome,
	skip?: RegistryRef,
): Promise<OntologyDeleteOutcome> {
	// 1. dd_ontology nodes of the tld — through the whole-tld authority
	// (ontology_state.ts retractOntology; ontology_single_writer_tripwire): this
	// module issues no DML. Step 3's record deletes would unproject each node
	// themselves (the record lifecycle), but a node with no source record (an
	// orphan) is only reached here.
	outcome.deletedNodes = (await retractOntology(safe)).length;

	// 2. every ontology_main registry row FOR THIS TLD (PHP delete_ontology step 2).
	// Resolved from the tld, never from the caller — the caller may be a
	// hierarchy1 record, which must survive a force_to_create rebuild.
	const skippedMain = skip?.sectionTipo === ONTOLOGY_MAIN_SECTION ? skip.sectionId : null;
	for (const mainId of await ontologyMainIds(safe, '')) {
		if (mainId === skippedMain) continue;
		await deleteRecord(ONTOLOGY_MAIN_SECTION, mainId);
		outcome.deletedRecords++;
	}

	// 3. every node record of the '{tld}0' section (when its table resolves).
	const nodesSection = mapTldToTargetSectionTipo(safe);
	// The tld's section node was just purged — drop every ontology-derived cache
	// so the table lookup below sees the current state. ('{tld}0' still resolves:
	// getMatrixTableFromTipo short-circuits any section_id-'0' tipo to
	// matrix_ontology BEFORE the node lookup, precisely for this moment.)
	await clearOntologyDerivedCaches();
	const nodesTable = await getMatrixTableFromTipo(nodesSection);
	if (nodesTable !== null) {
		const nodeRecords = (await sql.unsafe(
			`SELECT section_id FROM "${nodesTable}" WHERE section_tipo = $1`,
			[nodesSection],
		)) as { section_id: number }[];
		for (const record of nodeRecords) {
			await deleteRecord(nodesSection, Number(record.section_id));
			outcome.deletedRecords++;
		}
	}

	outcome.ok = true;
	return outcome;
}

/**
 * May deleting this registry record cascade into `tld`? Throws the refusal when
 * not: a protected TLD (`core`), or another record of the same registry still
 * declares it (`not_sole_declarer`, D3 a — the cascade would uninstall a TLD
 * the other record uses). The dd_core_api delete runs it for EVERY target
 * before the first cascade, so a multi-delete refuses whole.
 */
export async function assertRegistryCascadeAllowed(
	sectionTipo: string,
	sectionId: number,
	tld?: string | null,
): Promise<void> {
	const declared = tld ?? (await tldFromRegistryRecord(sectionTipo, sectionId));
	if (declared === null) return; // deleteOntologyMain refuses an unsafe tld itself
	const coordinates = { section_tipo: sectionTipo, section_id: sectionId };
	if (isProtectedTld(declared)) {
		throw teardownRefused(declared, 'core', {
			detail: 'a registry record declaring a core (or the suite test) TLD never cascades',
			coordinates,
		});
	}
	if (await anotherRegistryRowDeclaresTld(sectionTipo, sectionId, declared)) {
		throw teardownRefused(declared, 'not_sole_declarer', {
			detail: `another ${sectionTipo} record declares the same TLD — resolve the duplicate first`,
			coordinates,
		});
	}
}

/**
 * Uninstall the TLD of one registry record AND delete that record — the
 * single-target form of `deleteOntologyMains` (same transaction, same order).
 */
export async function deleteOntologyMain(
	sectionTipo: string,
	sectionId: number,
	deleteRecord: DeleteRecordFn,
): Promise<OntologyDeleteOutcome> {
	return deleteOntologyMains(sectionTipo, [sectionId], deleteRecord);
}

/**
 * Uninstall the TLD of EVERY listed registry record AND delete those records —
 * the dd_core_api / MCP delete cascade (delete_door.ts). `deleteRecord` runs
 * with the cascade suppressed by the caller (no recursion). ONE transaction for
 * ALL targets (RCD-44, multi-target residual): any failure — a refusal, an
 * unresolvable tld on any target, a deleteRecord that throws on target K, a SQL
 * error — rolls the whole set back, so no multi-delete half-uninstalls (targets
 * 1..K-1 gone, K.. kept). Re-thrown (joined to a caller's transaction, the
 * rollback is the caller's). An unresolvable tld answers `ok:false`, nothing
 * written. Outcome counts are summed over the targets.
 */
export async function deleteOntologyMains(
	sectionTipo: string,
	sectionIds: readonly number[],
	deleteRecord: DeleteRecordFn,
): Promise<OntologyDeleteOutcome> {
	// Ascending ids: the registry rows are locked in one order by every caller.
	const ids = [...new Set(sectionIds)].sort((left, right) => left - right);
	// Before the first lock: the caller's own rows are the cascade's first write.
	assertSectionInWriteScope(sectionTipo, CASCADE_SCOPE_DOOR);
	try {
		return await withTransaction(() => deleteOntologyMainsLocked(sectionTipo, ids, deleteRecord));
	} catch (error) {
		// Reads inside the rolled-back transaction may have cached its state.
		await clearOntologyDerivedCaches();
		throw error;
	}
}

/** How often an ontology35 caller re-reads a tld that moved between its read and its lock. */
const CALLER_TLD_ATTEMPTS = 3;

/** Every target's tld (target order), or the first target whose tld is missing/unsafe. */
type CallerTlds =
	| { readonly ok: true; readonly tlds: ReadonlyMap<number, string> }
	| { readonly ok: false; readonly sectionId: number };

/** Each target's registry tld, read with `lockClause`, in the (ascending) target order. */
async function readRegistryTlds(
	sectionTipo: string,
	ids: readonly number[],
	lockClause: LockClause,
): Promise<CallerTlds> {
	const tlds = new Map<number, string>();
	for (const sectionId of ids) {
		const tld = await readRegistryTld(sectionTipo, sectionId, lockClause);
		if (tld === null) return { ok: false, sectionId };
		tlds.set(sectionId, tld);
	}
	return { ok: true, tlds };
}

/**
 * Admission of every target BEFORE its teardown rows are locked: a refused
 * cascade (a core tld = every `<tld>0` record; a not-sole-declarer) refuses
 * fast, never row-locking (or waiting on a holder of) rows it will not touch.
 * Fail-fast only — the authoritative admission re-runs under the locks
 * (deleteOntologyMainsLocked).
 */
async function admitTargets(sectionTipo: string, tlds: ReadonlyMap<number, string>): Promise<void> {
	for (const [sectionId, tld] of tlds) {
		assertTeardownInWriteScope(tld);
		await assertRegistryCascadeAllowed(sectionTipo, sectionId, tld);
	}
}

/** The door name a write-scope refusal of this cascade carries. */
const CASCADE_SCOPE_DOOR = 'deleteOntologyMains';

/**
 * A tld teardown's declared footprint inside a write-section scope (RCD-30): its
 * ontology35 row and its `<tld>0` records — no read, so no lock and no race.
 */
function assertTeardownInWriteScope(tld: string): void {
	assertSectionInWriteScope(ONTOLOGY_MAIN_SECTION, CASCADE_SCOPE_DOOR);
	assertSectionInWriteScope(mapTldToTargetSectionTipo(tld), CASCADE_SCOPE_DOOR);
}

/** The teardown rows of every distinct tld, in ascending tld order (one order for every multi-cascade). */
async function lockTeardownRowsOf(
	sectionTipo: string,
	tlds: ReadonlyMap<number, string>,
): Promise<void> {
	await admitTargets(sectionTipo, tlds);
	for (const tld of [...new Set(tlds.values())].sort()) await lockTldTeardownRows(tld);
}

/** Did the tlds read under the lock equal the unlocked read, target by target? */
function sameTlds(read: ReadonlyMap<number, string>, locked: CallerTlds): boolean {
	if (!locked.ok) return false;
	return [...read].every(([sectionId, tld]) => locked.tlds.get(sectionId) === tld);
}

/**
 * The callers' registry rows and their tlds' teardown rows, row-locked in the
 * ONE global order every tld teardown uses (rebuild, hierarchy1 cascade, this):
 * hierarchy1 rows → per tld (ascending) its `<tld>0` rows then its ontology35
 * rows → (then, once ALL rows are held) the projection.
 *
 *  - hierarchy1 callers: their rows (ascending id) under the lock (each tld
 *    read once, under it), then the teardown rows — the rebuild's exact order.
 *  - ontology35 callers: each row IS one of the ontology35 rows, which rank
 *    AFTER the `<tld>0` rows; locking it first was a cycle with a concurrent
 *    rebuild / hierarchy1 cascade of the same tld (40P01). So the tlds are read
 *    unlocked, the teardown rows are locked (each caller's row among the
 *    ontology35 ones), and the tlds are re-read under that lock; a tld that
 *    moved in between is retried, then refused as a conflict.
 *
 * Answers every target's tld, or the first target whose tld is missing/unsafe
 * (the cascade refuses, nothing written).
 */
async function lockCallersAndTeardownRows(
	sectionTipo: string,
	ids: readonly number[],
): Promise<CallerTlds> {
	if (sectionTipo !== ONTOLOGY_MAIN_SECTION) {
		const locked = await readRegistryTlds(sectionTipo, ids, 'FOR UPDATE');
		if (locked.ok) await lockTeardownRowsOf(sectionTipo, locked.tlds);
		return locked;
	}
	for (let attempt = 0; attempt < CALLER_TLD_ATTEMPTS; attempt++) {
		const read = await readRegistryTlds(sectionTipo, ids, '');
		// Missing/unsafe: the caller refuses with nothing written — no lock needed.
		if (!read.ok) return read;
		await lockTeardownRowsOf(sectionTipo, read.tlds);
		const locked = await readRegistryTlds(sectionTipo, ids, 'FOR UPDATE');
		if (sameTlds(read.tlds, locked)) return locked;
	}
	throw new DedaloError('resource.conflict', {
		message: `deleteOntologyMain: a tld of ${sectionTipo}/[${ids.join(',')}] kept changing under the cascade`,
		coordinates: { section_tipo: sectionTipo, section_id: ids.join(',') },
	});
}

/**
 * The cascade body, inside its transaction: EVERY target's rows locked
 * (lockCallersAndTeardownRows — no write before the last lock), EVERY target
 * admitted, the projection lock of every tld; only then each target's teardown
 * and its registry record's own delete.
 */
async function deleteOntologyMainsLocked(
	sectionTipo: string,
	ids: readonly number[],
	deleteRecord: DeleteRecordFn,
): Promise<OntologyDeleteOutcome> {
	const locked = await lockCallersAndTeardownRows(sectionTipo, ids);
	if (!locked.ok) {
		const outcome = emptyOutcome();
		outcome.errors.push(
			`empty or unsafe tld for '${sectionTipo}/${locked.sectionId}' — cascade refused`,
		);
		return outcome;
	}
	// Authoritative: re-run under the locks (the fail-fast pass may have read a moved state).
	await admitTargets(sectionTipo, locked.tlds);
	await lockOntologyProjection(locked.tlds.values());
	const total = emptyOutcome();
	for (const [sectionId, tld] of locked.tlds) {
		const outcome = await tearDownTargetLocked(sectionTipo, sectionId, tld, deleteRecord);
		total.deletedNodes += outcome.deletedNodes;
		total.deletedRecords += outcome.deletedRecords;
	}
	total.ok = true;
	return total;
}

/** One admitted, locked target: its tld's teardown, then the registry record itself. */
async function tearDownTargetLocked(
	sectionTipo: string,
	sectionId: number,
	tld: string,
	deleteRecord: DeleteRecordFn,
): Promise<OntologyDeleteOutcome> {
	const outcome = await deleteOntologyByTld(tld, deleteRecord, { sectionTipo, sectionId });
	// The registry record itself — the one thing the by-tld sweep never touches.
	await deleteRecord(sectionTipo, sectionId);
	outcome.deletedRecords++;
	return outcome;
}

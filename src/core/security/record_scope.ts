/**
 * Per-record authorization scope (PHP assert_record_in_user_scope).
 *
 * The projects filter (component_filter_master / dd170) is a WRITE boundary as
 * well as a read boundary in Dédalo: a user who can edit a section may only
 * touch the records inside their authorized projects. Read paths get this for
 * free (readSection applies the projects filter), but the write handlers (save,
 * delete, duplicate) and the tool record gate must assert it EXPLICITLY on the
 * target section_id — otherwise a level-2 user can mutate a record they can
 * never see (a direct-object-reference / tenant-isolation break).
 *
 * This is the single implementation of that check, reused everywhere so the
 * write scope rule stays byte-identical to list/search enforcement: it runs a
 * PRINCIPAL-SCOPED existence search for the record's locator (buildSearchSql
 * applies the same projects filter as any list) and reports whether the record
 * is visible. A global admin is answered by the CALLER's admin arm
 * (principalCanAccessRecord: their own dd478 list only, RCY-163) — this function
 * makes no admin exception itself so it always answers the literal question "is
 * this record inside the projects filter?".
 *
 * NO SECTION IS SPECIAL-CASED HERE, and none may be. A rule that binds a
 * section (the USERS section's own-record/created_by/shared-projects rule is the
 * one that tempted it) belongs in the ASSEMBLER, where the list, the count, the
 * UNION branches and this existence probe all inherit it at once; a copy here
 * would be an ACL that answers one thing per record and another per list — the
 * exact shape of the oracle bug WC-2026-08-09-users-section-record-scope
 * records. This module therefore contains NO section tipo comparison at all.
 * Gated behaviourally by test/unit/oh1_permissions_native.test.ts "the
 * per-record answer EQUALS the list answer, record by record".
 */

import { chargeRequestBudget } from '../api/request_budget.ts';
import type { StoredSectionId } from '../concepts/locator.ts';
import { isValidTipo } from '../concepts/ontology.ts';
import { hostRecordId } from '../concepts/section_id.ts';
import { CLIENT_MAX_LIMIT, CLIENT_MAX_LOCATOR_PINS, sanitizeClientSqo } from '../concepts/sqo.ts';
import { sql } from '../db/postgres.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { findRecordTable, getSectionTableVerdict } from '../ontology/resolver.ts';
import { runSearch } from '../search/search_statement.ts';
import {
	buildRowsInScopeSql,
	buildSearchSql,
	linkSearchGates,
	type RecordIntent,
} from '../search/sql_assembler.ts';
import { type AllowListJudge, globalAdminAllowList, recordAllowList } from './filter_records.ts';
import { asLinkFloor, frontierRecordReference } from './frontier_scope.ts';
import { getPermissions, type Principal } from './permissions.ts';
import { admitRecords, noteScopeConsulted } from './scope_ledger.ts';
import { USERS_SECTION } from './user_identity.ts';

/**
 * True when a principal-scoped existence search for `sectionTipo/sectionId`
 * returns the record — i.e. it is inside the caller's projects filter. A door
 * with a global-admin arm never answers `true` for an admin outright: it asks
 * filter_records.ts globalAdminAllowList (the admin's own dd478 list binds them
 * too — RCY-163, WC-2026-08-12-filter-records-enforced); {@link
 * principalCanAccessRecord} is that door for one record.
 *
 * ONE RULE, TWO DOORS. Every section — the USERS section (dd128) included —
 * answers through the SAME predicate the list/search path applies, because this
 * function runs the real assembler (search/sql_assembler.ts buildSearchSql) with
 * the principal attached. The dd128 rule therefore lives in exactly one place,
 * buildUsersProjectsFilter, and a per-record answer can never drift from what
 * the list shows.
 *
 * DIVERGENCE FROM THE ORACLE, declared as
 * WC-2026-08-09-users-section-record-scope: PHP's per-record helper
 * security::user_can_access_record (class.security.php:1035-1058) short-circuits
 * only the caller's OWN dd128 row and then falls through to the component_filter
 * lookup, which dd128 has none of, so PHP `return true`s for EVERY user record —
 * an IDOR against its own list filter, which hides those same records. TS makes
 * the two doors agree on the restrictive side. PHP's own-record allowance is
 * kept, moved into the assembler predicate so the list honours it too (a
 * projects-less user must be able to read their own account).
 */
export async function isRecordInScope(
	sectionTipo: string,
	sectionId: number,
	principal: Principal,
	intent: RecordIntent = 'read',
): Promise<boolean> {
	const visible = await visibleSectionIds(sectionTipo, [sectionId], principal, intent);
	return visible.has(Number(sectionId));
}

/**
 * How many record addresses one scope probe pins at a time.
 *
 * The probe is an ORDINARY CLIENT SQO run through `sanitizeClientSqo`, and that
 * sanitizer CLAMPS both halves this depends on: `filter_by_locators` at
 * {@link CLIENT_MAX_LOCATOR_PINS} and `limit` at {@link CLIENT_MAX_LIMIT}
 * (config-driven). A chunk above either ceiling would be silently truncated —
 * and a truncated probe does not fail loudly, it HIDES records the caller may
 * legitimately see. The chunk is therefore derived from both ceilings rather
 * than declared, so an installation that lowers `searchClientMaxLimit` cannot
 * turn this into a silent under-answer.
 */
const SCOPE_PROBE_CHUNK = Math.max(1, Math.min(200, CLIENT_MAX_LIMIT, CLIENT_MAX_LOCATOR_PINS));

/**
 * THE PREDICATE, STATED ONCE — which of `sectionIds` this principal may see in
 * `sectionTipo`, asked of the real assembler in ONE statement per chunk.
 *
 * Both doors of this module run through here: {@link isRecordInScope} asks it
 * for a single id, {@link scopeInverseReferenceHits} asks it for a whole hit
 * list. That is deliberate and is the module's own law (see the docblock on
 * scopeInverseReferenceHits: "the boundary must never be re-decided per
 * caller") — a batched COPY of the rule would be a second ACL, free to drift
 * from the one the list path applies.
 *
 * WHY BATCHED (PERF-01 / P2-11). The per-hit form ran `sanitizeClientSqo` +
 * `buildSearchSql` + one `sql.unsafe` PER CANDIDATE: an identification pool of
 * 500 records cost 500 assembler runs and 500 round-trips, all of them the same
 * query with one number changed. `filter_by_locators` is the assembler's own
 * OR-of-locators shape, so the same predicate answers the whole chunk at once —
 * same WHERE clauses, same projects filter, same exemptions, one statement.
 *
 * `idsOnly` because a boolean needs no data columns: the ten wide jsonb columns
 * the default projection carries were never read by either caller.
 */
async function visibleSectionIds(
	sectionTipo: string,
	sectionIds: readonly number[],
	principal: Principal,
	intent: RecordIntent = 'read',
	/** Asked through a verified link ({@link LinkAdmittedSections}): the projects rule is lifted. */
	throughLink = false,
): Promise<Set<number>> {
	noteScopeConsulted();
	const visible = new Set<number>();
	for (let start = 0; start < sectionIds.length; start += SCOPE_PROBE_CHUNK) {
		const chunk = sectionIds.slice(start, start + SCOPE_PROBE_CHUNK);
		const scopeSqo = sanitizeClientSqo({
			section_tipo: [sectionTipo],
			filter_by_locators: chunk.map((sectionId) => ({
				section_tipo: sectionTipo,
				section_id: sectionId,
			})),
			// Exactly the chunk: every pinned record may legitimately be visible,
			// and a smaller limit would drop survivors as if they were denied.
			limit: chunk.length,
		});
		// `unknown`, not `number | string`: the driver's row type is not a
		// place to widen the section_id union (WC-2026-08-10-section-id-int-canonical
		// — section_id_int_tripwire ratchets this file at zero), and every use
		// below canonicalizes through Number() anyway.
		const rows = await runSearch<{ section_id: unknown }>(
			await buildSearchSql(scopeSqo, {
				principal,
				idsOnly: true,
				recordIntent: intent,
				// the assembler's own link rule: projects lifted, dd478 / Users / private presets kept
				...(throughLink ? { readFloor: asLinkFloor(undefined) } : {}),
			}),
		);
		for (const row of rows) visible.add(Number(row.section_id));
	}
	admitRecords(sectionTipo, visible);
	return visible;
}

/**
 * Admin-aware convenience wrapper over {@link isRecordInScope}: global admins are
 * unconditionally allowed (unscoped); everyone else must have the record inside
 * their projects filter. This is the SHARED per-record read/write scope gate —
 * every caller that addresses a record by (section_tipo, section_id) outside the
 * list/search path (get_data reads, resolve_data targets, MCP write tools) must
 * funnel through here so the tenant boundary cannot be forgotten at a new door
 * (foundation security audit AUTHZ-01/AUTHZ-02/AI-01: the filter was enforced
 * per-caller, not per-engine, so three doors skipped it).
 */
export async function principalCanAccessRecord(
	sectionTipo: string,
	sectionId: number,
	principal: Principal,
	intent: RecordIntent = 'read',
): Promise<boolean> {
	// PHP security::user_can_access_record (class.security.php:1007-1009): a
	// non-positive section_id is never accessible as a record, checked BEFORE
	// the global-admin bypass and for ALL sections (blocks record-level reach
	// to the root user dd128/-1 through get_data, MCP writes, change-plan).
	noteScopeConsulted();
	if (sectionId < 1) return false;
	// a global admin: unscoped by projects / ACL, NOT by their own dd478 (RCY-163)
	const admin = await globalAdminAllowList(principal);
	if (admin !== null) return admittedByList(admin, sectionTipo, sectionId);
	return isRecordInScope(sectionTipo, sectionId, principal, intent);
}

/**
 * May a DISPLAY read (a relation cell, a label) open a STORED locator's target? The
 * record scope of {@link principalCanAccessRecord}, and nothing where there is no
 * record of ours to scope — the caller's section / component grants judge those:
 *  - a target of a section with no matrix table, or a remote id ('000065686', 'Q42') of
 *    a section bound to an external service: the remote record, addressed VERBATIM;
 *  - the root user (dd128/-1): it resolves to a LABEL ({@link scopedLocatorAddress}).
 *
 * The SECTION decides what a non-address id is (RDA-582, the frontier's own law,
 * frontierRecordReference): on a local section '05' names no record, so it is refused —
 * waved through as "remote", a reader that casts it served record 5 unasked.
 */
export async function storedTargetInScope(
	principal: Principal,
	sectionTipo: string,
	sectionId: unknown,
): Promise<boolean> {
	noteScopeConsulted();
	const verdict = await getSectionTableVerdict(sectionTipo);
	// a table this version does not hold: there is no record of it to show (RDA-359)
	if (verdict.kind === 'unrecognized') return false;
	if (verdict.table === null) return true;
	const address = await frontierRecordReference(sectionTipo, sectionId);
	if (address === null) return false;
	if (address === 'external') return true;
	const scoped = scopedLocatorAddress(
		{ section_tipo: sectionTipo, section_id: address },
		USERS_SECTION,
	);
	return scoped === null || principalCanAccessRecord(sectionTipo, address, principal, 'read');
}

/**
 * May a reader who holds a LINK see what it shows of the stored target? (owner ruling
 * 2026-12-30, WC-2026-12-30-link-targets-not-project-scoped): a link the reader may read
 * always resolves, whatever PROJECT the target is in. The one record rule left is the
 * reader's own dd478 list, which hides a record everywhere, from an admin too. Where
 * there is no record of ours to judge, {@link storedTargetInScope}'s answers stand.
 *
 * For DISPLAY of a STORED locator only. Opening or editing the target still asks
 * {@link principalCanAccessRecord}; a locator the CLIENT supplied goes through
 * {@link filterPickedLocators}; publication keeps {@link storedTargetInScope}.
 */
export async function linkTargetVisible(
	principal: Principal,
	sectionTipo: string,
	sectionId: unknown,
): Promise<boolean> {
	noteScopeConsulted();
	const verdict = await getSectionTableVerdict(sectionTipo);
	if (verdict.kind === 'unrecognized') return false;
	if (verdict.table === null) return true;
	const address = await frontierRecordReference(sectionTipo, sectionId);
	if (address === null) return false;
	if (address === 'external') return true;
	return admittedByList(await recordAllowList(principal), sectionTipo, address);
}

/**
 * The global-admin arm's verdict on one record, ADMITTED in the request's scope
 * ledger like every other leg's survivor (RCZ-296): a restricted admin is a judged
 * principal (scope_ledger.ts), so an emitter must find what the list let through.
 */
function admittedByList(admin: AllowListJudge, sectionTipo: string, sectionId: number): boolean {
	if (!admin.admits(sectionTipo, sectionId)) return false;
	admitRecords(sectionTipo, [sectionId]);
	return true;
}

/**
 * THE HOST-RECORD DOOR: "who points at H/N" (and any read keyed on a host
 * record) is answered only for a host the caller may OPEN — read grant on the
 * host section, then the record scope of the record the query reads
 * ({@link hostRecordId}). Throws `perm.denied`. Shared by the related-host
 * read routes (section/read_facade.ts) and the references search
 * (search/builders/builder_references.ts): one id rule, one judgement.
 */
export async function assertHostRecordReadable(
	principal: Principal,
	sectionTipo: string,
	sectionId: unknown,
	door: string,
): Promise<void> {
	if ((await getPermissions(principal, sectionTipo, sectionTipo)) < 1) {
		throw new DedaloError('perm.denied', {
			message: `${door}: no read grant on host section '${sectionTipo}'`,
			coordinates: { section_tipo: sectionTipo },
		});
	}
	const recordId = hostRecordId(sectionId);
	if (recordId === null) return;
	if (!(await principalCanAccessRecord(sectionTipo, recordId, principal))) {
		throw new DedaloError('perm.denied', {
			message: `${door}: host ${sectionTipo}/${recordId} is outside the caller's record scope`,
			coordinates: { section_tipo: sectionTipo, section_id: recordId },
		});
	}
}

/**
 * THE BATCHED HOST-RECORD DOORS (RCY-022) — {@link assertHostRecordReadable} and
 * {@link principalCanAccessRecord} for a whole host LIST: the related search's
 * `filter_by_locators` is a wire list (up to the schema's bound), and judging it one
 * entry at a time ran one assembler + one statement per entry — a single reader's
 * request made thousands of sequential probes. Same predicate, same refusal (the
 * first refused host → `perm.denied`): entries are deduped per section, a
 * non-positive id is refused before any probe (as principalCanAccessRecord), and the
 * scope is asked once per section per chunk ({@link visibleSectionIds}).
 */
export async function assertHostRecordsInScope(
	principal: Principal,
	hosts: readonly { readonly section_tipo: string; readonly section_id: number }[],
	door: string,
): Promise<void> {
	noteScopeConsulted();
	for (const [sectionTipo, ids] of distinctIdsBySection(hosts)) {
		const refused = await firstRefusedHostId(sectionTipo, ids, principal);
		if (refused === null) continue;
		throw new DedaloError('perm.denied', {
			message: `${door}: host ${sectionTipo}/${refused} is outside the caller's record scope`,
			coordinates: { section_tipo: sectionTipo, section_id: refused },
		});
	}
}

/**
 * {@link assertHostRecordReadable} for a list: the read grant on every distinct host
 * section, then {@link assertHostRecordsInScope} on the entries that address a record
 * of ours ({@link hostRecordId}; a remote id is judged by the section grant alone).
 */
export async function assertHostRecordsReadable(
	principal: Principal,
	hosts: readonly { readonly section_tipo: string; readonly section_id: unknown }[],
	door: string,
): Promise<void> {
	for (const sectionTipo of new Set(hosts.map((host) => host.section_tipo))) {
		if ((await getPermissions(principal, sectionTipo, sectionTipo)) >= 1) continue;
		throw new DedaloError('perm.denied', {
			message: `${door}: no read grant on host section '${sectionTipo}'`,
			coordinates: { section_tipo: sectionTipo },
		});
	}
	const records = hosts.flatMap((host) => {
		const id = hostRecordId(host.section_id);
		return id === null ? [] : [{ section_tipo: host.section_tipo, section_id: id }];
	});
	await assertHostRecordsInScope(principal, records, door);
}

/** Host ids grouped by section, each id once, in first-seen order. */
function distinctIdsBySection(
	hosts: readonly { readonly section_tipo: string; readonly section_id: number }[],
): Map<string, number[]> {
	const bySection = new Map<string, Set<number>>();
	for (const host of hosts) {
		const ids = bySection.get(host.section_tipo) ?? new Set<number>();
		ids.add(host.section_id);
		bySection.set(host.section_tipo, ids);
	}
	return new Map([...bySection].map(([tipo, ids]) => [tipo, [...ids]]));
}

/** The first of `ids` the principal may not open in `sectionTipo`, or null. */
async function firstRefusedHostId(
	sectionTipo: string,
	ids: readonly number[],
	principal: Principal,
): Promise<number | null> {
	// a non-positive id is never a record — before the admin bypass (principalCanAccessRecord)
	const invalid = ids.find((id) => id < 1);
	if (invalid !== undefined) return invalid;
	const admin = await globalAdminAllowList(principal);
	if (admin !== null) return ids.find((id) => !admittedByList(admin, sectionTipo, id)) ?? null;
	const visible = await visibleSectionIds(sectionTipo, ids, principal);
	return ids.find((id) => !visible.has(id)) ?? null;
}

/**
 * THE WRITE-DOOR TARGET GATE (P1-2, closes SEC-05) — the throwing form of
 * {@link principalCanAccessRecord}, in the order that matters.
 *
 * The three record-lifecycle doors (save, duplicate, delete) each wrote the scope check
 * as `if (!principal.isGlobalAdmin) { isRecordInScope(...) }`. That inlines the admin
 * bypass ABOVE the non-positive-id refusal, so for an admin-flagged principal the
 * refusal never executed at all — and `root_user_hidden_tripwire` asserted the property
 * of the FUNCTION while every DOOR skipped it. Root (dd128/-1) is a strictly higher tier
 * than global admin everywhere else in the codebase, and its password was rewritable by
 * any global admin holding a level-2 grant on `(dd128, dd133)`.
 *
 * Calling this instead makes the order un-inlineable: the non-positive-id refusal is
 * inside the same function as the bypass, ahead of it, exactly as
 * `principalCanAccessRecord` has always had it.
 *
 * ONE LEGITIMATE FLOW WRITES A NON-POSITIVE RECORD ID, AND EXACTLY ONE — MEASURED, not
 * assumed. Every `matrix*` table carrying a `section_id` was counted read-only on
 * 2026-08-28 across the suite database and the live installation `dedalo_v7_mht`: the
 * ONLY row with `section_id < 1` anywhere is `matrix_users` dd128/-1, root itself. And
 * by construction: root is seeded by the install SQL
 * (`install/db/dedalo_install.pgsql.gz`, one COPY row), not through the API;
 * `createSectionRecord` allocates from the section counter and can only return a
 * positive id; both delete engines already refuse `sectionId < 1` themselves
 * (`delete_record.ts:73` and `:544`); the fixtures and the test corpus insert through
 * `insertMatrixRecordWithCounter`, positive by construction.
 *
 * That one flow is ROOT EDITING ITS OWN ACCOUNT — `selfServiceAccountWrite`, below. The
 * first shape of this gate had no exception, and the side effect nobody chose was that
 * root could no longer change its own password or its own email through the engine
 * either, while `password_reset.ts` excludes root from the emailed recovery flow by the
 * same `id > 0` rule: an installation with no in-engine way to rotate its most
 * privileged credential. (2026-11-21, S07: the owner then ruled exactly that for the
 * PASSWORD — refused at the record-write chokepoint, security/root_password_guard.ts;
 * name, email and image remain root's to edit through this exception.)
 */
export async function assertRecordWriteTarget(
	sectionTipo: string,
	sectionId: number,
	principal: Principal,
	operation: string,
	options: {
		/**
		 * The ONE exception to the non-positive-id refusal: the actor is editing one of
		 * its OWN account's self-editable components on its OWN record.
		 *
		 * A BOOLEAN, computed by the caller through `permissions.isSelfServiceAccountWrite`
		 * — deliberately not a section tipo or a component tipo passed in here. This
		 * module contains no section comparison at all, and none may be added: a rule
		 * that binds a section belongs in the ASSEMBLER, where the list, the count, the
		 * UNION branches and the existence probe all inherit it at once (see the module
		 * docblock and WC-2026-08-09-users-section-record-scope). The predicate lives
		 * beside `SELF_EDITABLE_COMPONENTS`, which is the only place that set is stated.
		 *
		 * It is re-checked against `principal.userId` here anyway, so a caller that
		 * passes `true` for someone else's record still gets the ordinary refusal.
		 */
		selfServiceAccountWrite?: boolean;
	} = {},
): Promise<void> {
	if (options.selfServiceAccountWrite === true && sectionId === principal.userId) return;
	// WRITE intent: an owner-bound section (the search presets) admits only the
	// rows the principal OWNS here, not the public ones it may read (E3, RCY-040)
	// — the assembler states which (sql_assembler.ts buildPresetOwnerFilter).
	if (await principalCanAccessRecord(sectionTipo, sectionId, principal, 'write')) return;
	throw new DedaloError('perm.out_of_scope', {
		message:
			sectionId < 1
				? `${operation}: ${sectionTipo}/${String(sectionId)} is not a writable record address — a non-positive section_id is refused for EVERY caller, global admins included (only the account itself may edit its own name/email/password/image).`
				: `${operation}: ${sectionTipo}/${String(sectionId)} is outside the caller's scope`,
		coordinates: { section_tipo: sectionTipo, section_id: sectionId, operation },
	});
}

/** False for a section naming a table this version does not hold (a definition defect). */
async function tableIsKnown(sectionTipo: string): Promise<boolean> {
	return (await getSectionTableVerdict(sectionTipo)).kind !== 'unrecognized';
}

/** No section admitted beyond the principal's own grant. */
const NO_ADMITTED_SECTIONS: ReadonlySet<string> = new Set();

/**
 * LEG 1 of {@link scopeInverseReferenceHits}, extracted so each leg stays one
 * readable decision: the hits whose SECTION the principal may read, in input
 * order, together with the per-section id sets the projects probe then asks
 * about (deduplicated for the query, re-expanded onto the input by the caller).
 * One `getPermissions` per distinct section, cached across the walk. A section naming a
 * table this version does not hold drops here for everyone, as a refused grant does
 * (RDA-1567): no record of it can be judged or shown, and the probe behind this leg
 * refuses such a section, which refused the whole read of the healthy record it points at.
 */
async function hitsWithSectionGrant<T extends { section_tipo: string; section_id: number }>(
	hits: readonly T[],
	principal: Principal,
	admittedSections: ReadonlySet<string> = NO_ADMITTED_SECTIONS,
): Promise<{ granted: T[]; probeIds: Map<string, Set<number>> }> {
	const sectionReadable = new Map<string, boolean>();
	const granted: T[] = [];
	const probeIds = new Map<string, Set<number>>();
	for (const hit of hits) {
		let readable = sectionReadable.get(hit.section_tipo);
		if (readable === undefined) {
			readable =
				(admittedSections.has(hit.section_tipo) ||
					(await getPermissions(principal, hit.section_tipo, hit.section_tipo)) >= 1) &&
				(await tableIsKnown(hit.section_tipo));
			sectionReadable.set(hit.section_tipo, readable);
		}
		if (!readable) continue;
		granted.push(hit);
		const ids = probeIds.get(hit.section_tipo);
		if (ids === undefined) probeIds.set(hit.section_tipo, new Set([Number(hit.section_id)]));
		else ids.add(Number(hit.section_id));
	}
	return { granted, probeIds };
}

/**
 * Drop record hits a principal cannot reach (AUTHZ-05) — the LIST-shaped twin of
 * {@link principalCanAccessRecord}. A hit survives only when the caller (a)
 * holds a read grant on its SECTION and (b) has the RECORD inside their projects
 * filter. A global admin skips both legs and is bound by their own dd478 list
 * only (RCY-163). One
 * getPermissions per distinct section (cached); ONE STATEMENT per (section,
 * chunk of {@link SCOPE_PROBE_CHUNK} records) — never one per hit.
 *
 * NAMED for the door it was written at: the inverse scan
 * (search_related.findInverseReferences) is a shared low-level primitive that
 * runs over 'all' owning sections with NO principal — many system paths
 * (diffusion resolve, observers, children) depend on it staying unscoped — so
 * the USER-FACING doors (the relation-list panel + its paginator count) scope
 * its output here before emitting existence / labels / counts. Before this, a
 * non-admin holding only the HOST record's read grant enumerated referencing
 * records in sections + projects they had zero access to.
 *
 * The RULE is general, so the function is too: any deliberately unscoped scan
 * (an inverse-reference walk, a vector hit list, an identification candidate
 * pool) gates through this one implementation at its user-facing door — import
 * it as {@link scopeRecordHits} when the caller is not inverse references. The
 * boundary must never be re-decided per caller.
 *
 * Deliberately silent about what it dropped: a "n hidden" count is an existence
 * oracle for records the caller may not see.
 */
export async function scopeInverseReferenceHits<
	T extends { section_tipo: string; section_id: number },
>(
	hits: T[],
	principal: Principal,
	admittedSections: ReadonlySet<string> = NO_ADMITTED_SECTIONS,
): Promise<T[]> {
	noteScopeConsulted();
	// a global admin: no grant / projects / ACL leg — their dd478 only (RCY-163)
	const admin = await globalAdminAllowList(principal);
	if (admin !== null) {
		return hits.filter((hit) => admittedByList(admin, hit.section_tipo, Number(hit.section_id)));
	}

	// LEG 1 — the section read grant (or the door's own admission), per
	// distinct section, in input order.
	const { granted, probeIds } = await hitsWithSectionGrant(hits, principal, admittedSections);

	// LEG 2 — the projects boundary, ONE probe per (section, chunk). The ids are
	// deduplicated for the query and re-expanded onto the input below, so a hit
	// repeated in the input is not silently collapsed, and the survivors come
	// back in INPUT ORDER: callers rank by score/similarity, and a reordered
	// answer would be a wire change nobody asked for.
	const visible = new Map<string, Set<number>>();
	for (const [sectionTipo, ids] of probeIds) {
		const throughLink = linkSectionsOf(admittedSections).has(sectionTipo);
		visible.set(
			sectionTipo,
			await visibleSectionIds(sectionTipo, [...ids], principal, 'read', throughLink),
		);
	}
	return granted.filter(
		(hit) => visible.get(hit.section_tipo)?.has(Number(hit.section_id)) === true,
	);
}

/** A caller's SELECT yielding `(section_tipo, section_id)` rows, bound to its own `$1..$N`. */
export interface BoundRows {
	readonly sql: string;
	readonly params: readonly unknown[];
}

/**
 * THE SET-SHAPED TWIN of {@link scopeInverseReferenceHits}: the rows of `rows`
 * that survive this principal's scope, as a bound SELECT of the same columns —
 * the same two legs, asked of the database instead of a hit list the caller
 * fetched, for a question whose candidate set has no bound (the related
 * search's count, page and past-the-page probe — D1 2026-10-21 — and READ-4's
 * indexation-grid probe).
 *
 * - global admin: unscoped, as in the hit-list door — `rows` unchanged;
 * - LEG 1, the section read grant: the DISTINCT sections the rows land in (one
 *   row per section, never per record), judged by the same grant check
 *   ({@link hitsWithSectionGrant});
 * - LEG 2, the per-record scope: each granted section's records joined under
 *   the assembler's own predicate (search/sql_assembler.ts buildRowsInScopeSql).
 *
 * Bounded whatever the candidate count: one statement here (the section list,
 * at most one row per SECTION) plus what the predicate builders read through
 * their caches; the caller's own statement then counts / windows / EXISTS-tests
 * the scoped set. No granted section ⇒ the empty set. A row naming no section
 * (NULL) names no record: it reaches the grant leg as no readable section and
 * is dropped there.
 *
 * `sectionsFrom` (optional): a SUPERSET of `rows` whose sections LEG 1 lists
 * instead — for a caller whose `rows` is already narrowed by an earlier scope
 * (the indexation probe: owner scope, then the section_top scope), so the
 * section statement reads the same rows whatever the earlier leg kept (READ-4's
 * bound: the cost may not depend on what is visible). A granted section with no
 * row in `rows` only adds a predicate that matches nothing.
 */
export async function scopedRows(
	rows: BoundRows,
	principal: Principal,
	sectionsFrom: BoundRows = rows,
): Promise<BoundRows> {
	noteScopeConsulted();
	const admin = await globalAdminAllowList(principal);
	if (admin?.unrestricted === true) return rows;
	const sections = (
		(await sql.unsafe(
			`SELECT DISTINCT scoped_rows.section_tipo FROM (${sectionsFrom.sql}) AS scoped_rows`,
			sectionsFrom.params as (string | number | null)[],
		)) as { section_tipo: string | null }[]
	).map((row) => ({ section_tipo: row.section_tipo ?? '', section_id: 0 }));
	// a global admin with a dd478 list: every INSTALLED section, the list only (RCY-163)
	// — buildRowsInScopeSql applies no grant / ACL leg to an admin, the list to all. A
	// row naming no section, or one this install has no table for, names no record: the
	// grant leg drops it for anyone else, and so does this arm (it threw before).
	const granted =
		admin !== null
			? await sectionsWithRecordTable(sections)
			: (await hitsWithSectionGrant(sections, principal)).granted;
	return buildRowsInScopeSql(
		rows,
		granted.map((hit) => hit.section_tipo),
		principal,
	);
}

/** The sections that can hold a record here: a valid tipo with a matrix table. */
async function sectionsWithRecordTable<T extends { section_tipo: string }>(
	sections: readonly T[],
): Promise<T[]> {
	const kept: T[] = [];
	for (const section of sections) {
		if (!isValidTipo(section.section_tipo)) continue;
		if ((await findRecordTable(section.section_tipo)) !== null) kept.push(section);
	}
	return kept;
}

/**
 * {@link scopedRows} bound to one principal — the `scope` a principal-free
 * sink (search/search_related.ts) takes, so the sink stays free of the
 * security layer and every asker of one related question (count, page, probe)
 * scopes it through THIS one predicate. A user-facing door passes it; a system
 * walk passes none (AUTHZ-05 door registry,
 * security_audit_2026_07_23_tripwire).
 */
export function rowScopeFor(principal: Principal): (rows: BoundRows) => Promise<BoundRows> {
	return (rows) => scopedRows(rows, principal);
}

/**
 * Does ANY row of `rows` survive this principal's scope? One EXISTS over
 * {@link scopedRows} — stopping at the first visible record. Discloses a
 * boolean about records the caller may see, nothing about the others.
 * `sectionsFrom`: as {@link scopedRows}.
 */
export async function anyRowInScope(
	rows: BoundRows,
	principal: Principal,
	sectionsFrom: BoundRows = rows,
): Promise<boolean> {
	const scoped = await scopedRows(rows, principal, sectionsFrom);
	const found = (await sql.unsafe(
		`SELECT EXISTS (SELECT 1 FROM (${scoped.sql}) AS any_rows) AS found`,
		scoped.params as (string | number | null)[],
	)) as { found: boolean }[];
	return found[0]?.found === true;
}

/**
 * The name callers that are NOT inverse references import
 * {@link scopeInverseReferenceHits} by (the identification candidate pool is the
 * first). An ALIAS, never a copy: one implementation of the rule, two readable
 * doors — and the AUTHZ-05 tripwire keeps pinning the original export.
 */
export const scopeRecordHits = scopeInverseReferenceHits;

/** A record address the primitive judges: a locator-shaped hit. */
export type ScopeAddress = { section_tipo: string; section_id: StoredSectionId };

/**
 * THE RECORD-SCOPE PRIMITIVE (RC deep audit W2, G1b) — the ONE door every read
 * door's record set passes through before it is emitted: which of these records
 * may `principal` see? Three legs, all of them the rule the list applies:
 *
 *  1. the SECTION read grant (`getPermissions(section, section) >= 1`), per
 *     distinct section;
 *  2. the PROJECTS filter and
 *  3. the RECORD ACL — both asked of the real assembler (`buildSearchSql` with
 *     the principal attached), so a per-record answer can never drift from the
 *     list's.
 *
 * A global admin skips the grant / projects / ACL legs and is bound by their own
 * dd478 allow-list only (RCY-163); a non-positive id is never a
 * record (the root user's dd128/-1 stays a label only).
 *
 * THREE SHAPES, ONE RULE:
 *  - `scopeRecords(principal, hits)` — a locator-shaped list (any sections):
 *    the survivors, in INPUT order, duplicates kept;
 *  - `scopeRecords(principal, section, ids)` — ids of one section: the
 *    admitted ids, in input order;
 *  - `scopeRecords(principal, rows)` — a bound SELECT of `(section_tipo,
 *    section_id)` rows whose candidate set has no bound: the scoped SELECT
 *    ({@link scopedRows}).
 *
 * The survivors are ADMITTED in the request's scope ledger
 * (security/scope_ledger.ts), which is what an emitter's
 * `assertEmissionScoped` and the dispatch door's `scoped` check read. Silent
 * about what it dropped — a "n hidden" count is an existence oracle.
 */
export function scopeRecords<T extends ScopeAddress>(
	principal: Principal,
	hits: readonly T[],
	options?: ScopeRecordsOptions,
): Promise<T[]>;
export function scopeRecords(
	principal: Principal,
	section: string,
	ids: readonly StoredSectionId[],
): Promise<number[]>;
export function scopeRecords(principal: Principal, rows: BoundRows): Promise<BoundRows>;
export async function scopeRecords(
	principal: Principal,
	target: readonly ScopeAddress[] | string | BoundRows,
	idsOrOptions?: readonly StoredSectionId[] | ScopeRecordsOptions,
): Promise<unknown> {
	if (typeof target === 'string') {
		return scopeSectionIds(principal, target, Array.isArray(idsOrOptions) ? idsOrOptions : []);
	}
	if (isBoundRows(target)) return scopedRows(target, principal);
	const options = Array.isArray(idsOrOptions) ? {} : ((idsOrOptions ?? {}) as ScopeRecordsOptions);
	return scopeAddressList(principal, target, options);
}

/**
 * A door's admitted sections that also carry A VERIFIED LINK'S TARGET SECTIONS (owner
 * ruling 2026-12-30, WC-2026-12-30-link-targets-not-project-scoped): the tree picker of
 * a link shows the records of the link's targets whatever PROJECT they are in, as the
 * link's own search does. A record of a `linkSections` member is judged as a search
 * through the link judges it (search/sql_assembler.ts, a {@link asLinkFloor} floor):
 * the caller's dd478 list, the Users rule and the owner of a private preset still bind.
 *
 * It rides the `admittedSections` every tree door already threads, so no door can pass
 * the one and forget the other. Minted on the server only, from a picker scope the
 * server verified (area/read.ts pickerLinkSections); a READ admission, never a write's.
 */
export interface LinkAdmittedSections extends ReadonlySet<string> {
	readonly linkSections: ReadonlySet<string>;
}

/** `admitted` (LEG 1, as before) carrying the link's target sections (LEG 2 lifted on them). */
export function asLinkAdmittedSections(
	admitted: Iterable<string>,
	linkSections: Iterable<string>,
): LinkAdmittedSections {
	return Object.assign(new Set(admitted), { linkSections: new Set(linkSections) });
}

/** The link target sections an admission carries ({@link LinkAdmittedSections}), or none. */
function linkSectionsOf(admitted: ReadonlySet<string>): ReadonlySet<string> {
	return (admitted as Partial<LinkAdmittedSections>).linkSections ?? NO_ADMITTED_SECTIONS;
}

/** Options of the list shape of {@link scopeRecords}. */
export interface ScopeRecordsOptions {
	/**
	 * Sections the DOOR itself admits without the principal's section grant —
	 * the verified tree picker's target sections (owner decision (i),
	 * ts_api treeAdmission). LEG 1 only: the projects filter and the record
	 * ACL still apply to every record of them.
	 */
	readonly admittedSections?: ReadonlySet<string>;
}

function isBoundRows(target: readonly ScopeAddress[] | BoundRows): target is BoundRows {
	return !Array.isArray(target);
}

/** The list shape: positive ids only, then {@link scopeInverseReferenceHits}. */
async function scopeAddressList<T extends ScopeAddress>(
	principal: Principal,
	hits: readonly T[],
	options: ScopeRecordsOptions = {},
): Promise<T[]> {
	noteScopeConsulted();
	const addressable = hits.filter((hit) => Number(hit.section_id) >= 1);
	const normalized = addressable.map((hit) => ({
		hit,
		section_tipo: hit.section_tipo,
		section_id: Number(hit.section_id),
	}));
	const kept = await scopeInverseReferenceHits(
		normalized,
		principal,
		options.admittedSections ?? NO_ADMITTED_SECTIONS,
	);
	return kept.map((entry) => entry.hit);
}

/** The one-section shape: the admitted ids, input order. */
async function scopeSectionIds(
	principal: Principal,
	section: string,
	ids: readonly StoredSectionId[],
): Promise<number[]> {
	const hits = ids.map((id) => ({ section_tipo: section, section_id: Number(id) }));
	return (await scopeAddressList(principal, hits)).map((hit) => hit.section_id);
}

/**
 * AUTHZ-02 — drop CLIENT-SUPPLIED target locators the principal may not resolve.
 *
 * A non-admin must not read the child values of a record outside their projects
 * filter by injecting its locator and letting the standard expansion resolve it.
 * Two doors hand the engine locators that never came from a stored record — the
 * search-chip `resolve_data` path and the WC-079 temporal scratch graft — and
 * both must scope them.
 *
 * Extracted so the two cannot drift: the scratch store shipped without this
 * filter and was a live cross-tenant read (a level-1 grant plus an injected
 * locator returned another tenant's field values).
 *
 * Locators with no (section_tipo, section_id) identity carry nothing to scope
 * and pass through. An unrestricted global admin keeps every locator; a restricted
 * one is judged per locator (principalCanAccessRecord: their dd478 list, RCY-163).
 *
 * (!) Applied at READ time, not only at write time: a principal's projects
 * assignment can change after a locator was stored, so a write-time filter alone
 * would let a stale row outlive the grant that justified it.
 */
export async function filterLocatorsInScope<T extends Record<string, unknown>>(
	locators: readonly T[],
	principal: Principal | undefined,
	usersSectionTipo: string,
): Promise<T[]> {
	if (principal === undefined || locators.length === 0) return [...locators];
	const admin = await globalAdminAllowList(principal);
	if (admin?.unrestricted === true) return [...locators];
	noteScopeConsulted();
	// RCZ-073: each DISTINCT record once, one batched probe per section (the
	// assertHostRecordsInScope shape), charged to the request budget BEFORE the probes —
	// a stored scratch pick of thousands of locators was one statement per locator.
	const bySection = new Map<string, Set<number>>();
	for (const locator of locators) {
		const address = scopedLocatorAddress(locator, usersSectionTipo);
		if (address === null) continue;
		const ids = bySection.get(address.section_tipo) ?? new Set<number>();
		ids.add(address.section_id);
		bySection.set(address.section_tipo, ids);
	}
	chargeRequestBudget(
		[...bySection.values()].reduce((sum, ids) => sum + ids.size, 0),
		'record_scope.locators',
	);
	const admitted = new Map<string, Set<number>>();
	for (const [sectionTipo, ids] of bySection) {
		admitted.set(sectionTipo, await admittedRecordIds(sectionTipo, [...ids], principal, admin));
	}
	return locators.filter((locator) => {
		const address = scopedLocatorAddress(locator, usersSectionTipo);
		return address === null || admitted.get(address.section_tipo)?.has(address.section_id) === true;
	});
}

/** The link targets a pick is free of the projects rule in: every one whose search is not gated (linkSearchGates). */
async function freeLinkSections(linkTargets: ReadonlySet<string>): Promise<ReadonlySet<string>> {
	const free = new Set<string>();
	for (const section of linkTargets) if (!(await linkSearchGates(section))) free.add(section);
	return free;
}

/** The picks of free link targets the principal's own record list does not withhold (linkTargetVisible). */
async function visibleLinkTargets<T extends Record<string, unknown>>(
	locators: readonly T[],
	principal: Principal,
): Promise<T[]> {
	const visible: T[] = [];
	for (const locator of locators) {
		if (await linkTargetVisible(principal, locator.section_tipo as string, locator.section_id)) {
			visible.push(locator);
		}
	}
	return visible;
}

/**
 * CLIENT-SUPPLIED locators of a LINK the caller holds: the values picked in a search
 * panel or an unsaved form. Picking follows the search that offered them
 * (sql_assembler.ts {@link linkSearchGates}): a target in one of the link's CONFIGURED
 * sections is judged by the caller's dd478 list alone; any other locator (a section the
 * link does not target, the Users section, a private preset) keeps the full
 * {@link filterLocatorsInScope} rule. `linkTargets` comes from the server's config.
 */
export async function filterPickedLocators<T extends Record<string, unknown>>(
	locators: readonly T[],
	principal: Principal | undefined,
	linkTargets: ReadonlySet<string>,
): Promise<T[]> {
	if (principal === undefined || locators.length === 0) return [...locators];
	const free = await freeLinkSections(linkTargets);
	const isFree = (locator: T): boolean =>
		typeof locator.section_tipo === 'string' && free.has(locator.section_tipo);
	const judged = new Set<T>(
		await filterLocatorsInScope(
			locators.filter((locator) => !isFree(locator)),
			principal,
			USERS_SECTION,
		),
	);
	for (const locator of await visibleLinkTargets(locators.filter(isFree), principal)) {
		judged.add(locator);
	}
	return locators.filter((locator) => judged.has(locator));
}

/**
 * The record a locator addresses, or null when it addresses none to scope: no
 * (section_tipo, section_id) identity, or the root user locator (dd128/-1) — that one
 * resolves to a LABEL only, and PHP resolves it for any caller with section-level
 * permission (activity "who" chips must render); record access to it stays blocked by
 * the assembler's section_id > 0 filter and principalCanAccessRecord.
 */
function scopedLocatorAddress(
	locator: Record<string, unknown>,
	usersSectionTipo: string,
): { section_tipo: string; section_id: number } | null {
	const sectionTipo = locator.section_tipo;
	const sectionId = locator.section_id;
	if (typeof sectionTipo !== 'string' || sectionId === undefined || sectionId === null) return null;
	if (sectionTipo === usersSectionTipo && Number(sectionId) === -1) return null;
	return { section_tipo: sectionTipo, section_id: Number(sectionId) };
}

/**
 * The ids of one section the principal may open — principalCanAccessRecord's rule,
 * batched: a non-positive or non-integer id is never a record; a restricted global
 * admin by their own dd478 list (RCY-163); everyone else through the batched projects /
 * ACL probe. Admitted in the scope ledger either way.
 */
async function admittedRecordIds(
	sectionTipo: string,
	ids: readonly number[],
	principal: Principal,
	admin: AllowListJudge | null,
): Promise<Set<number>> {
	const records = ids.filter((id) => Number.isInteger(id) && id >= 1);
	if (admin !== null) {
		return new Set(records.filter((id) => admittedByList(admin, sectionTipo, id)));
	}
	if (records.length === 0 || !(await tableIsKnown(sectionTipo))) return new Set();
	return visibleSectionIds(sectionTipo, records, principal);
}

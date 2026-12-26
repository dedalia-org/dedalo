/**
 * THE SCOPE LEDGER — the runtime half of the one record-scope rule (RC deep
 * audit W2, G1b: RCX-004 / RCX-012 / RCX-020 / RCX-034 / RCX-161 …).
 *
 * THE DEFECT CLASS. Every read door that emits records re-implemented "may this
 * principal see this record" — and some skipped a leg: the tree node doors read
 * the record raw, the relation_related references labelled inverse hits with no
 * principal, the record-jobs and lock doors stopped at the section grant. The
 * predicate itself was never wrong; it was a call a door could forget.
 *
 * THE FIX, IN TWO HALVES.
 *  1. ONE predicate: `record_scope.ts` `scopeRecords` (section grant + projects +
 *     record ACL, asked of the real assembler). Every door's record set passes
 *     through it — or comes out of the assembler itself with the principal
 *     attached (`buildSearchSql(…, { principal })`), which is the same predicate.
 *  2. THIS LEDGER makes "passes through it" a runtime fact instead of a review
 *     finding. Per request (the mutable `recordScope` slot of the request
 *     context, created by the dispatch door — request-scoped by construction):
 *       - `consulted`: the predicate ran at least once (even on an empty set);
 *       - `admitted`: the (section, id) pairs it ADMITTED.
 *     Two checks read it, ARMED in a test process (`NODE_ENV=test`) or a dev
 *     server (`DEDALO_DEV_MODE=true`) and inert in production:
 *       - {@link assertEmissionScoped} — an EMITTER refuses a record the
 *         predicate never admitted for this request: `internal.invariant`. The
 *         emitters that call it are exactly {@link SCOPE_CHECKED_EMITTERS} (a
 *         closed set: the `door` argument is typed by it, and
 *         record_scope_doors_tripwire pins that every member has its call). An
 *         emitter outside it is NOT runtime-checked — its scope is the door's
 *         predicate call alone (RCY-429).
 *       - the dispatch door (`api/dispatch.ts`) refuses an `ok` answer from a
 *         door classified `scoped` in `record_scope_doors.ts` when the predicate
 *         was never consulted, and from an `admin_only` door when the principal
 *         is not a global admin. COARSE by design: `consulted` is one
 *         request-wide boolean (any principal-attached statement sets it, a count
 *         or another section's included), so it catches a door that never asks
 *         the predicate, not one that asks it and then emits something else —
 *         that is the emitter check's job, where an emitter has one.
 *
 * WHO IS EXEMPT. No principal (an internal read: jobs, installer, harnesses) and
 * a GLOBAL ADMIN WITH NO dd478 LIST of their own pass every check: there is nothing
 * to scope. A global admin bound by their own list is judged like anyone else
 * ({@link isJudgedPrincipal}, RCZ-296).
 *
 * WHY INERT IN PRODUCTION. The checks are the gate's eyes, not the boundary:
 * the boundary is the predicate the door calls. A production request must never
 * 500 because a ledger was not fed; a dev server and every test run see it at
 * once. Measured by `test/unit/scope_records_native.test.ts` (the probes that
 * fire each check) and the per-door behavioural matrix.
 */

import { readString } from '../../config/readers.ts';
import { isTestProcess } from '../../config/suite_database.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { currentRequestContext } from './request_context.ts';

/**
 * THE EMITTERS THAT CALL {@link assertEmissionScoped} — closed (RCY-429). Each names the
 * point where a record's CONTENT leaves the engine:
 *  - a thesaurus tree node build;
 *  - a relation_related reference label;
 *  - the get_data context record (section/read.ts);
 *  - a relation_index pool entry (the pointing record's related_list cells) — ONE
 *    per door: the get_data door (emitPoolEntry) and the section-read door
 *    (emitRelatedListChildren, RCZ-108);
 *  - a portal target expanded under a WITHHOLDING regime (the inverse engines —
 *    relation_children, relation_index — whose page is record-scoped:
 *    relation_core.ts expandPortalLocator; an ordinary portal is not record-scoped
 *    by this rule and is not checked);
 *  - a frame bag read from a SIBLING section's record (relation_core.ts
 *    frameBagRecord, RCZ-026): another record's dataframe entries;
 *  - an OPTION LIST enumerated outside the assembler (Q5.9, P2-4): the projects
 *    picker/datalist and list value (filter_projects.ts getUserAuthorizedProjects)
 *    — every dd153 label/id it offers. Every record-option shape is classified in
 *    record_scope_doors.ts OPTION_EMITTER_POSTURE.
 *  - an indexation-grid GROUP (indexation_grid.ts buildGridRows): the top record whose id
 *    and head cells the group carries, scoped apart from its rows (RDA-1506).
 * A component_info WIDGET is no emitter: it shows its whole set to whoever may read the
 * component_info (owner ruling E-1, WC-2026-12-24-info-widgets-show-everything).
 */
export const SCOPE_CHECKED_EMITTERS = [
	'ts_object.buildNodeData',
	'related.labelOfReference',
	'read.get_data.context_record',
	'relation_index.emitPoolEntry',
	'relation_index.emitRelatedListChildren',
	'relation_core.expandPortalLocator',
	'relation_core.frameBagRecord',
	'filter_projects.authorized_projects',
	'indexation_grid.group',
] as const;

/** One of {@link SCOPE_CHECKED_EMITTERS}. */
export type ScopeCheckedEmitter = (typeof SCOPE_CHECKED_EMITTERS)[number];

/**
 * The checked emitters whose predicate is NOT scopeRecords — they admit for
 * themselves ({@link admitForEmitter}) and are judged ONLY against that own
 * admission: a record another door's scopeRecords admitted in the same request
 * never admits it here (the projects picker offers MEMBERSHIP ∩ dd478, which a
 * readable dd153 record is not). Closed.
 */
export const OWN_JUDGE_EMITTERS = ['filter_projects.authorized_projects'] as const;

/** One of {@link OWN_JUDGE_EMITTERS}. */
export type OwnJudgeEmitter = (typeof OWN_JUDGE_EMITTERS)[number];

function isOwnJudgeEmitter(door: ScopeCheckedEmitter): door is OwnJudgeEmitter {
	return (OWN_JUDGE_EMITTERS as readonly string[]).includes(door);
}

/** The per-request ledger the dispatch door creates (mutable on purpose — see the header). */
export interface RecordScopeLedger {
	/** The predicate ran at least once in this request. */
	consulted: boolean;
	/**
	 * The door DECLARED that this answer carries no record (declareRecordless):
	 * the reason, or undefined. A scoped door's answer passes the door check
	 * when the predicate ran OR the door declared it emits none.
	 */
	recordless?: string;
	/** Section tipo → the ids the predicate admitted (filled only while armed). */
	readonly admitted: Map<string, Set<number>>;
	/**
	 * Own-judge emitter → section tipo → the ids THAT emitter's own predicate
	 * admitted ({@link admitForEmitter}; filled only while armed, created on first
	 * use). Read by that emitter's check alone — never by another emitter's.
	 */
	emitterAdmitted?: Map<string, Map<string, Set<number>>>;
	/**
	 * The request's principal is a global admin bound by their OWN dd478 list
	 * (RCZ-296, the RCY-163 class): judged like any scoped principal. Set by the
	 * dispatch door while armed ({@link isRestrictedAdmin}); an unrestricted admin
	 * stays unjudged — no record key binds them.
	 */
	restrictedAdmin?: boolean;
}

/** A fresh, empty ledger — one per request (api/dispatch.ts runHandlerScoped). */
export function newRecordScopeLedger(): RecordScopeLedger {
	return { consulted: false, admitted: new Map() };
}

/**
 * Are the checks live? A test process or a dev server. Read per call (a gate
 * flips DEDALO_DEV_MODE), never memoized.
 */
export function scopeGuardArmed(): boolean {
	return isTestProcess() || readString('DEDALO_DEV_MODE') === 'true';
}

/** The current request's ledger, or undefined outside a dispatched request. */
function currentLedger(): RecordScopeLedger | undefined {
	return currentRequestContext()?.recordScope;
}

/** The predicate ran (called by record_scope.ts and the assembler, on every call). */
export function noteScopeConsulted(): void {
	const ledger = currentLedger();
	if (ledger !== undefined) ledger.consulted = true;
}

/**
 * A `scoped` door's branch that emits NO record (a menu, an area's structure,
 * a deep link without a record id, an id that addresses no matrix record)
 * says so, with its reason — explicitly, at the branch. The default stays
 * fail-closed: a scoped answer that neither consulted the predicate nor
 * declared itself recordless is refused by the door check.
 */
export function declareRecordless(reason: string): void {
	const ledger = currentLedger();
	if (ledger !== undefined && ledger.recordless === undefined) ledger.recordless = reason;
}

/**
 * The predicate ADMITTED these records (record_scope.ts survivors; rows a
 * principal-attached assembler statement returned). Recorded only while armed —
 * production keeps no per-request set.
 */
export function admitRecords(sectionTipo: string, sectionIds: Iterable<unknown>): void {
	const ledger = currentLedger();
	if (ledger === undefined || !scopeGuardArmed()) return;
	let ids = ledger.admitted.get(sectionTipo);
	if (ids === undefined) {
		ids = new Set();
		ledger.admitted.set(sectionTipo, ids);
	}
	for (const id of sectionIds) ids.add(Number(id));
}

/**
 * An OWN-JUDGE emitter ({@link OWN_JUDGE_EMITTERS}) admits for ITSELF: its judge,
 * written apart from the code that builds the list, records what it admits here,
 * and only `door`'s check reads it. The ids never reach the shared `admitted`
 * set, so they pre-admit nothing to an emitter that needs scopeRecords; and the
 * shared set admits nothing to `door`. Recorded only while armed.
 */
export function admitForEmitter(
	door: OwnJudgeEmitter,
	sectionTipo: string,
	sectionIds: Iterable<unknown>,
): void {
	const ledger = currentLedger();
	if (ledger === undefined || !scopeGuardArmed()) return;
	ledger.emitterAdmitted ??= new Map();
	let bySection = ledger.emitterAdmitted.get(door);
	if (bySection === undefined) {
		bySection = new Map();
		ledger.emitterAdmitted.set(door, bySection);
	}
	const ids = bySection.get(sectionTipo) ?? new Set<number>();
	bySection.set(sectionTipo, ids);
	for (const id of sectionIds) ids.add(Number(id));
}

/** Rows carrying `section_tipo` + `section_id` (an assembler result) — admitted pairwise. */
export function admitRecordRows(rows: readonly unknown[]): void {
	if (currentLedger() === undefined || !scopeGuardArmed()) return;
	for (const row of rows) {
		const address = rowAddress(row);
		if (address !== null) admitRecords(address.sectionTipo, [address.sectionId]);
	}
}

/** A row's (section_tipo, section_id) address, or null when it carries none. */
function rowAddress(row: unknown): { sectionTipo: string; sectionId: unknown } | null {
	if (typeof row !== 'object' || row === null) return null;
	const { section_tipo: sectionTipo, section_id: sectionId } = row as Record<string, unknown>;
	if (typeof sectionTipo !== 'string' || sectionId === undefined || sectionId === null) return null;
	return { sectionTipo, sectionId };
}

/** Is the current request one the checks judge (dispatched, armed, a scoped principal)? */
function judgedRequest(): RecordScopeLedger | null {
	const context = currentRequestContext();
	const ledger = context?.recordScope;
	if (ledger === undefined || !scopeGuardArmed()) return null;
	return isJudgedPrincipal(context?.principal, ledger) ? ledger : null;
}

/**
 * A SCOPED principal — the ones both checks judge: any non-admin, and a global admin
 * bound by their own dd478 list (RCZ-296: before, every global admin was skipped,
 * so no backstop saw a door that ignored a restricted admin's list).
 */
export function isJudgedPrincipal(
	principal: { readonly isGlobalAdmin: boolean } | undefined,
	ledger: RecordScopeLedger,
): boolean {
	if (principal === undefined) return false;
	return !principal.isGlobalAdmin || ledger.restrictedAdmin === true;
}

/**
 * Is this principal a global admin bound by their own dd478 list? Asked ONCE per
 * request by the dispatch door, only while armed (a test process / dev server), so
 * production pays nothing. Dynamic import: filter_records is a security sibling the
 * ledger otherwise does not need.
 */
export async function isRestrictedAdmin(
	principal: { readonly isGlobalAdmin: boolean; readonly userId: number } | undefined,
): Promise<boolean> {
	if (principal === undefined || !principal.isGlobalAdmin || !scopeGuardArmed()) return false;
	const { globalAdminAllowList } = await import('./filter_records.ts');
	return (await globalAdminAllowList(principal))?.unrestricted === false;
}

/**
 * THE EMITTER CHECK: refuse to emit `sectionTipo/sectionId` unless the one
 * predicate admitted it in this request (for an own-judge emitter: its own
 * judge did — {@link admitForEmitter}, and nothing else counts). `door` names the emitter for the
 * operator line. Inert outside a judged request (header).
 */
export function assertEmissionScoped(
	door: ScopeCheckedEmitter,
	sectionTipo: string,
	sectionId: unknown,
): void {
	const ledger = judgedRequest();
	if (ledger === null) return;
	if (admittedFor(ledger, door, sectionTipo, Number(sectionId))) return;
	throw new DedaloError('internal.invariant', {
		message: `${door}: emitted ${sectionTipo}/${Number(sectionId)} without the record-scope predicate admitting it (security/record_scope.ts scopeRecords)`,
		coordinates: { door, section_tipo: sectionTipo, section_id: Number(sectionId) },
	});
}

/**
 * Did `door`'s predicate admit the record? An own-judge emitter reads ONLY its own
 * admission ({@link admitForEmitter}); every other emitter the shared one.
 */
function admittedFor(
	ledger: RecordScopeLedger,
	door: ScopeCheckedEmitter,
	sectionTipo: string,
	sectionId: number,
): boolean {
	const admitted = isOwnJudgeEmitter(door)
		? ledger.emitterAdmitted?.get(door)?.get(sectionTipo)
		: ledger.admitted.get(sectionTipo);
	return admitted?.has(sectionId) === true;
}

/**
 * THE DOOR CHECK (api/dispatch.ts), run after the handler answered `ok` to a
 * {@link isJudgedPrincipal} — any non-admin, and a global admin bound by their own
 * dd478 list — in an armed process:
 *  - a door classified `scoped` must have consulted the predicate;
 *  - a door classified `admin_only` must never have answered at all.
 * `records` is the door's record-scope posture (record_scope_doors.ts).
 */
export function assertDoorAnswerScoped(
	door: string,
	records: string,
	ledger: RecordScopeLedger,
	globalAdmin = false,
): void {
	if (records === 'scoped' && !ledger.consulted && ledger.recordless === undefined) {
		throw new DedaloError('internal.invariant', {
			message: `${door}: answered without consulting the record-scope predicate or declaring a recordless answer (security/record_scope_doors.ts classifies it 'scoped')`,
			coordinates: { door },
		});
	}
	// a restricted global admin is judged for the record key, but IS a global admin
	if (records === 'admin_only' && !globalAdmin) {
		throw new DedaloError('internal.invariant', {
			message: `${door}: answered a principal that is no global admin (security/record_scope_doors.ts classifies it 'admin_only')`,
			coordinates: { door },
		});
	}
}

/**
 * THE STAGED MACHINE-NAME CONFIG CARRIER (staged machine-name config plan P2,
 * WC-2026-11-04-ontology-machine-names addendum 2026-12-07). A user's component
 * save that leaves an ontology node's machine-name configuration incomplete (a
 * STAGED kind — without_flag / required / flag_mismatch, owner decision D4)
 * COMMITS (machine_name_save.ts assertMachineNameTransition, mode `stage`); the
 * projection holds the node until the record is consistent. This module is how
 * that fact leaves the write:
 *
 *  1. REGISTRATION — `registerStagedConfigRecord(target)`, called by the verdict
 *     INSIDE the write's transaction, queues one commit action
 *     (registerCommitAction — runs only after COMMIT; a ROLLBACK discards the
 *     queue, a ROLLBACK TO SAVEPOINT truncates what was queued after the
 *     savepoint, so a refused/rolled-back save never counts, logs or notifies).
 *     The record ADDRESS is deduped AT COMMIT, by the actions that actually run
 *     (the transaction memo, postgres.ts getTransactionMemo: a joined nested
 *     withTransaction shares the outer memo and the outer commit queue) — never
 *     at registration, which a savepoint rollback would outlive.
 *  2. AT COMMIT, ALWAYS — a counter (`ontology_machine_name_staged`) and one log
 *     line per committed staged record, whether anyone listens or not: the
 *     scheduler, an obligation replay, a job (a BACKGROUND tool run commits after
 *     its request's collector was drained), the MCP stdio server (no collector, no
 *     notices channel in its answer — a stated limit, WC-2026-11-04 addendum
 *     2026-12-07) and a test calling the write path directly have no envelope, and
 *     the operator must still see it. Then, when the request opened a COLLECTOR, the address joins
 *     it.
 *  3. DRAIN — `drainStagedConfigNotices()`, called by the dispatch chokepoint
 *     (api/dispatch.ts) after the handler, for EVERY action: each collected
 *     address is RECOMPUTED post-commit through the one predicate
 *     (machine_name_save.ts configStateOf — the live state of the whole record),
 *     and a notice `ontology.machine_name_staged` {node} is emitted ONLY for a
 *     record whose configuration is STILL incomplete. A later write in the same
 *     transaction (or request) that completed it ⇒ no notice. The notices merge
 *     into the answer's `notices[]` (ok:true envelopes only — see LIMITS).
 *
 * THE COLLECTOR rides the request context (security/request_context.ts
 * `stagedConfig`): created EAGERLY by dispatchRqo for every dispatched action. A
 * spread-derived context (`{...ctx}`, select_family.ts's principal-less label
 * read) carries the SAME object by construction; read_floor.ts asCaller builds a
 * fresh literal and FORWARDS it by hand. A fresh-literal context that does not
 * forward it (diffusion/export/grid.ts's read-only export scope) has no collector
 * — a staged write below it would be counted + logged, not noticed (none runs
 * there today). Outside a dispatched request, `withStagedConfigCollector(fn)`
 * opens one (tests, a surface that builds its own envelope). The collector's
 * contents are request-scoped BY CONSTRUCTION (one object per request, no module
 * state).
 *
 * LIMITS, stated:
 *  - a FAILURE envelope (`ok:false`) never carries notices (ERRORS_SPEC §3:
 *    `notices` belongs to the success shape only): a staged write that
 *    COMMITTED before the action later failed is counted + logged, not noticed
 *    (dispatch.ts withStagedConfigNotices does not even drain);
 *  - a write outside any transaction (the verdict always runs inside one — this
 *    is a backstop) is counted, logged and collected at once.
 */

import { incrementCounter } from '../api/counter_store.ts';
import { getTransactionMemo, registerCommitAction } from '../db/postgres.ts';
import { specOf } from '../errors/registry.ts';
import type { ApiNotice } from '../errors/schema.ts';
import { buildTipo, requiredOntologyTld } from '../ontology/tld.ts';
import {
	currentRequestContext,
	type RequestContext,
	runWithRequestContext,
	type StagedConfigCollector,
} from '../security/request_context.ts';
import { configStateOf, type MachineNameTarget } from './machine_name_save.ts';

/** The ONE notice code this module emits (registry: notice-only). */
const STAGED_NOTICE_CODE = 'ontology.machine_name_staged';

/** The transaction-memo key of the per-transaction set of addresses noted at COMMIT. */
const STAGED_IN_TRANSACTION = Symbol('staged_config_notices.addresses');

/** A record's dedupe key: one address, one entry (table included — two tables never share a row). */
function addressKey(target: MachineNameTarget): string {
	return `${target.table}|${target.sectionTipo}|${target.sectionId}`;
}

/**
 * The node a record defines, as an operator names it: `<tld><section_id>` for a
 * canonical `<tld>0` record; the record address otherwise (an override record
 * never stages — D6 — but the drain must not invent a tipo for one).
 */
function nodeOf(target: MachineNameTarget): string {
	const tld = requiredOntologyTld(target.sectionTipo);
	return tld === null
		? `${target.sectionTipo}/${target.sectionId}`
		: buildTipo(tld, target.sectionId);
}

/** A fresh, empty collector (dispatchRqo creates one per request, eagerly). */
export function newStagedConfigCollector(): StagedConfigCollector {
	return { records: new Map() };
}

/**
 * THE REGISTRATION (module header §1) — call INSIDE the write's transaction,
 * after the verdict decided to commit a staged kind. Every call queues its own
 * commit action; the DEDUPE happens when the queue DRAINS (`firstAtCommit`), so
 * it follows the commit queue exactly: an action a ROLLBACK TO SAVEPOINT
 * truncated never runs and never claims its address, and a later staged write
 * of the same record that does commit is counted and collected.
 */
export function registerStagedConfigRecord(target: MachineNameTarget): void {
	const key = addressKey(target);
	// Captured NOW (inside the request's scope); the commit action runs after
	// the transaction, still in the caller's async chain, but the capture keeps
	// it independent of any context swap between here and COMMIT.
	const collector = currentRequestContext()?.stagedConfig;
	const snapshot = { ...target };
	const committed = committedInTransaction();
	const onCommit = (): void => {
		if (firstAtCommit(committed, key)) noteCommittedStaged(key, snapshot, collector);
	};
	if (!registerCommitAction(onCommit)) onCommit();
}

/**
 * The ambient transaction's set of addresses ALREADY NOTED at its commit (the
 * transaction memo — a joined nested withTransaction shares it and the outer
 * commit queue), or undefined outside a transaction (nothing to dedupe across).
 * Filled only by commit actions that actually RUN — never at registration.
 */
function committedInTransaction(): Set<string> | undefined {
	const memo = getTransactionMemo();
	if (memo === undefined) return undefined;
	let committed = memo.get(STAGED_IN_TRANSACTION) as Set<string> | undefined;
	if (committed === undefined) {
		committed = new Set();
		memo.set(STAGED_IN_TRANSACTION, committed);
	}
	return committed;
}

/** True the first time `key` is noted at this transaction's commit; always true outside one. */
function firstAtCommit(committed: Set<string> | undefined, key: string): boolean {
	if (committed === undefined) return true;
	if (committed.has(key)) return false;
	committed.add(key);
	return true;
}

/** AT COMMIT (module header §2): counter + log ALWAYS, then the collector when one listens. */
function noteCommittedStaged(
	key: string,
	target: MachineNameTarget,
	collector: StagedConfigCollector | undefined,
): void {
	incrementCounter('ontology_machine_name_staged');
	console.warn(
		`[machine_name] STAGED write committed: ${nodeOf(target)} (${target.table} ${target.sectionTipo}/${target.sectionId}) — machine-name configuration incomplete, the projection holds the node until it is complete`,
	);
	collector?.records.set(key, target);
}

/**
 * Run `fn` with a collector in scope. The ambient request's collector is reused
 * when it has one (dispatchRqo creates it eagerly — the common case, a no-op
 * here); otherwise a derived context carries a fresh one, forwarding every
 * other field of the ambient context (its mutable `frontierRefusals` included,
 * through a getter/setter pair, so a refusal noted inside still reaches it).
 */
export function withStagedConfigCollector<T>(fn: () => Promise<T>): Promise<T> {
	const ambient = currentRequestContext();
	if (ambient?.stagedConfig !== undefined) return fn();
	return runWithRequestContext(contextWithCollector(ambient, newStagedConfigCollector()), fn);
}

/** The ambient context (or a bare one outside any request) plus a collector. */
function contextWithCollector(
	ambient: RequestContext | undefined,
	stagedConfig: StagedConfigCollector,
): RequestContext {
	if (ambient === undefined) return { session: null, requestId: '', clientIp: '', stagedConfig };
	return {
		principal: ambient.principal,
		session: ambient.session,
		requestId: ambient.requestId,
		clientIp: ambient.clientIp,
		recordScope: ambient.recordScope,
		surface: ambient.surface,
		stagedConfig,
		get frontierRefusals() {
			return ambient.frontierRefusals;
		},
		set frontierRefusals(refusals) {
			ambient.frontierRefusals = refusals;
		},
	};
}

/**
 * THE DRAIN (module header §3): the notices of the collector (default: the
 * ambient request's), each address recomputed post-commit; the collector is
 * EMPTIED (a second drain answers nothing). Never throws: a recompute that
 * fails is logged and skipped — the writes are already durable, and a notice is
 * never worth failing the answer they belong to.
 */
export async function drainStagedConfigNotices(
	collector: StagedConfigCollector | undefined = currentRequestContext()?.stagedConfig,
): Promise<ApiNotice[]> {
	if (collector === undefined || collector.records.size === 0) return [];
	const targets = [...collector.records.values()];
	collector.records.clear();
	const notices: ApiNotice[] = [];
	for (const target of targets) {
		if (await stillIncomplete(target)) notices.push(stagedNotice(nodeOf(target)));
	}
	return notices;
}

/** True when the record's live configuration still has a defect (the recompute). */
async function stillIncomplete(target: MachineNameTarget): Promise<boolean> {
	try {
		const state = await configStateOf(target);
		return state !== null && state.defects.length > 0;
	} catch (error) {
		console.warn(
			`[machine_name] staged-config recompute failed for ${nodeOf(target)} — no notice: ${error instanceof Error ? error.message : String(error)}`,
		);
		return false;
	}
}

/** One `ontology.machine_name_staged` notice (label + retryable from the registry row). */
function stagedNotice(node: string): ApiNotice {
	const spec = specOf(STAGED_NOTICE_CODE);
	return {
		code: STAGED_NOTICE_CODE,
		label_key: spec.label_key,
		retryable: spec.retryable,
		details: { node },
	};
}

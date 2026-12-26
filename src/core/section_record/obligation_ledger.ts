/**
 * THE OBLIGATION LEDGER — the observer half of every record write, owned by the
 * write chokepoint instead of remembered by the doors (CLOSURE_PLAN Step 2:
 * CORE-1; WC-2026-09-30-record-write-obligation-ledger).
 *
 * A record write owes the observer cascade (PHP component_common::Save() →
 * propagate_to_observers): every OBSERVER of a changed key must recompute, and
 * the records a write DROPPED must be visited too — a removed locator's mirror
 * still lists the record, and only its before-image names it. That was a call
 * each door made for itself, and the doors that forgot are the findings: the
 * time machine's whole-record restore and both undelete doors never propagated,
 * so an undeleted referencer was missing from every mirror it feeds until a
 * reconcile, and a restored term brought its mirror slot back VERBATIM.
 *
 * THE SHAPE. `afterRecordWrite` (record_write.ts) declares WHAT changed — a
 * per-key before/after (`keys`, `replace`), a whole record born or gone
 * (`birth`, `death`), or nothing to observe (`none`, `cascade-owned`) — and this
 * module turns it into ONE entry per write:
 *
 *   - `saved` = the value after, `removed` = `removedLocators(before, after)`
 *     (the ONE removed-set rule — the save door, the restores and the undeletes
 *     share it; it used to be two copies kept in step by a test);
 *   - `selfRecompute` = the COVERED OBSERVER slots of a write that must not
 *     declare them (a replace keeps the live mirror, an undelete writes the
 *     snapshot's, a restore its past value): never propagated, recomputed from
 *     truth — and the recompute ALWAYS hops, its own observers' one news of it.
 *
 * WHEN IT DRAINS (B6). Inside a transaction the entry is queued on the
 * COMMIT-ONLY lane (postgres.ts registerCommitAction), ONE registration per
 * write: a ROLLBACK discards it with the state it would have propagated, and a
 * savepoint rollback truncates exactly the entries queued after the savepoint
 * (the commit queue records its savepoint positions). Entries are NEVER
 * coalesced — merging a first before-image with a last after-image loses the
 * target a rolled-back middle write removed. With no transaction at all the
 * entry drains inline. Either way the recompute reads COMMITTED state and opens
 * its own transactions, which is why propagation refuses to run inside one.
 *
 * DEDUP. One CascadeGuard per transaction (its memo, keyed by a module symbol):
 * every entry of one transaction shares its visited/recomputed sets, so a
 * target touched by N writes of one logical operation (a record delete
 * rewriting 1,189 holders) recomputes once. The recompute is idempotent and
 * reads truth, so for FIRST-ORDER mirrors the order entries drain in cannot
 * change the result. LIMIT, stated (execute-once — the ledgered divergence
 * WC-2026-08-02-observer-cascade-bounded-flag): a mirror OF a mirror is read
 * once per operation. When an earlier entry's cascade recomputes it while a
 * LATER entry's restored mirror still holds its snapshot (committed, not yet
 * converged — a save queued before a soft-cascade restore in one transaction),
 * it reads the snapshot's phantom, and the restored mirror's own convergence
 * hop is deduplicated away: that observer stays stale until observer_reconcile
 * (measured 2026-10-01; WC-2026-09-30-record-write-obligation-ledger, stated limits).
 *
 * FAILURE. A drain never rethrows and never drops silently: propagation counts
 * its own failures (`observers_propagation_failed`), the drain counts anything
 * that escapes it, and `scripts/observer_reconcile.ts` repairs a stale mirror.
 * A committed write is never undone because a DERIVED recompute failed.
 *
 * DURABLE (RCD-24, WC-2026-11-28-durable-observer-obligations). The queued drain
 * lives in memory, so a restart between COMMIT and drain used to lose it — a
 * stale mirror nothing would ever recompute. Every entry that owes propagation
 * is therefore ALSO written as a dd1604 Pending task (pending_task_store.ts,
 * kind `observer_obligation`) INSIDE the transaction that creates it: a rollback
 * — or a savepoint rollback, exactly like the commit queue's truncation —
 * leaves no row. The drain SETTLES it: a drain with no swallowed failure
 * (CascadeGuard.failures) deletes the row; a failed one records attempts + 1
 * and the last error (state `failed` after PENDING_TASK_MAX_ATTEMPTS). The next
 * boot REPLAYS what a dead process left (replayPendingObligations), one shared
 * guard per original transaction (the payload's `group`, marked like the
 * original), entries in write order. Graceful shutdown waits for the drains in
 * flight (awaitObligationDrains); what it cannot wait for stays in the table.
 * An entry with no transaction drains inline, its row autocommitted first.
 *
 * THE IN-TRANSACTION BUDGET (RCY-236). One transaction may write a whole table
 * (an update transform's move_lang / move_locator: keyset-PAGED reads, ONE
 * transaction), and every entry queued in memory holds its item arrays, its
 * closure and its guard marks until COMMIT — the heap grew with the table. Past
 * LEDGER_MEMORY_ENTRIES queued entries a transaction SPILLS: a further entry
 * that owes propagation is written ONLY to its dd1604 row, never queued;
 * the transaction keeps O(1) of it (the group and its id range). After COMMIT
 * two group actions (registerCommitActionOnce — re-registered after a
 * savepoint rollback that truncated them) do what the boot replay does, from
 * the store, page by page: the MARKER, queued before the transaction's first
 * in-memory drain, marks every spilled row's slots on the transaction guard
 * (so no drain clears a slot a spilled write wrote — as enqueue marks), and
 * the GROUP DRAIN, queued at the first spill (write order kept), claims and
 * settles each spilled row under that same guard. LIMIT, stated: the marks of
 * a write that owes NO propagation (an unobserved key) are kept in memory —
 * one short key per slot, no row to spill them to.
 *
 * Dynamic imports only toward section/record/ (import_scc_tripwire): this module
 * is loaded by the chokepoint every write goes through.
 */

import { incrementCounter } from '../api/counter_store.ts';
import { DATAFRAME_RELATION_TYPE } from '../concepts/subdatum.ts';
import {
	getTransactionMemo,
	holdProcessLiveness,
	isInTransaction,
	registerCommitAction,
	registerCommitActionOnce,
	registerCommitMark,
	registerCommitTail,
	sql,
	withTransaction,
} from '../db/postgres.ts';
import { timeMachineHighWater } from '../db/time_machine.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { reportDegraded } from '../errors/swallow.ts';
import { getMatrixTableFromTipo } from '../ontology/resolver.ts';
import {
	currentApplicationLang,
	currentDataLang,
	type RequestLangs,
	runWithRequestLangs,
} from '../resolve/request_lang.ts';
import {
	type CascadeDeferral,
	type CascadeStep,
	cascadeStepKey,
	type DeferredRows,
	newCascadeDeferral,
} from '../section/record/cascade_deferral.ts';
import { MAX_CASCADE_DEPTH } from '../section/record/observer_limits.ts';
import type { CascadeGuard } from '../section/record/observers.ts';
import type { Principal } from '../security/permissions.ts';
import { currentPrincipal, runWithRequestContext } from '../security/request_context.ts';
// The two row writes go through the namespace (one binding the gate can fault —
// durable_observer_obligation_native G: an unsettled delete, an unrecorded insert).
import * as store from './pending_task_store.ts';
import {
	claimPendingTask,
	failureSentence,
	type ListedPendingTask,
	listReplayableTasks,
	PENDING_TASK_MAX_ATTEMPTS,
} from './pending_task_store.ts';
import type { RecordWriteTarget } from './record_write.ts';

/**
 * Entries a transaction queues IN MEMORY before it spills (see THE
 * IN-TRANSACTION BUDGET). A save door's transaction holds a handful; a bulk
 * transaction past this keeps O(1) per further entry. Exported for the gate.
 */
export const LEDGER_MEMORY_ENTRIES = 1_000;

/**
 * Transaction-memo key a GATE sets to lower the budget for its transaction
 * (no module state: the value dies with the transaction). Exported for the gate.
 */
export const LEDGER_MEMORY_BUDGET_KEY = Symbol('obligation_ledger.memory_budget');

/**
 * Transaction-memo key a GATE sets (to `true`) so this transaction's spill
 * MARKER fails as a lost connection would — the failure path of
 * markSpilled is otherwise unreachable on a healthy database. Taken into the
 * spill state at the first spill; never set by the engine.
 */
export const LEDGER_SPILL_MARK_FAULT_KEY = Symbol('obligation_ledger.spill_mark_fault');

/** The dd1604 kind of a durable observer obligation (pending_task_store.ts). */
export const OBSERVER_OBLIGATION_KIND = 'observer_obligation';

/** One key a write changed: its value before (read under the row lock) and after. */
export interface KeyChange {
	column: string;
	tipo: string;
	before: readonly unknown[];
	after: readonly unknown[];
}

/**
 * WHAT A WRITE CHANGED, declared by the writer — required on every
 * afterRecordWrite call, so no writer can leave the observer half unstated.
 *
 *  - `keys`: a per-key write (persistRecordKeys and its siblings);
 *  - `replace`: a whole-column write over a live row (persistRecordColumns),
 *    with the covered observer slots it pinned to the live value;
 *  - `birth`: a whole record that did not exist before (create, duplicate, an
 *    undelete) — before is empty;
 *  - `death`: a whole record that exists no more (the record delete) — after is
 *    empty;
 *  - `recompute`: nothing written to the slots, but the record's COVERED
 *    OBSERVER slots named must be recomputed from truth (the soft-cascade
 *    restore, which puts a wiped record's keys back but never its mirrors —
 *    record_write.ts requestCoveredSlotRecompute);
 *  - `cascade-owned`: the observer recompute's own mirror write — the cascade
 *    hops itself (observers.ts emitCascadeHop), a ledger entry would re-enter it;
 *  - `none`: nothing observable (a stamp-only write), with the reason.
 *
 * `verbatim` (birth, recompute): the write kept the record's OWN modified stamps
 * (a verbatim undelete — the bulk revert's; a restore whose run owns the
 * record's stamps). A derived recompute of THIS record's
 * covered slots, drained for any write of the same transaction, then writes the
 * mirror WITHOUT stamping it: the stamps are the snapshot's, and a revert of the
 * revert compares them (see transactionGuard / VERBATIM below).
 */
export type ObservedDeclaration =
	| { kind: 'keys'; changes: readonly KeyChange[]; actor: number; now?: Date }
	| {
			kind: 'replace';
			changes: readonly KeyChange[];
			selfRecompute: readonly string[];
			actor: number;
			now?: Date;
	  }
	| {
			kind: 'birth';
			columns: Readonly<Record<string, unknown>>;
			selfRecompute?: readonly string[];
			verbatim?: boolean;
			actor: number;
			now?: Date;
	  }
	| {
			kind: 'recompute';
			slots: readonly string[];
			verbatim?: boolean;
			actor: number;
			now?: Date;
	  }
	| { kind: 'death'; columns: Readonly<Record<string, unknown>>; actor: number; now?: Date }
	| { kind: 'cascade-owned' }
	| { kind: 'none'; reason: string };

/**
 * What the drain hands back to an interactive caller: the recomputed observer
 * data items whose target IS the written record (PHP observers_data — the save
 * response carries them so the edited record's info widget refreshes). Filled
 * after COMMIT; empty when an ambient transaction defers the drain past the
 * caller's return.
 */
export interface WriteReceipt {
	observersData: unknown[];
}

/** One queued write: what to propagate, for whom, as whom. */
interface LedgerEntry {
	target: RecordWriteTarget;
	/**
	 * One per observed key: the value after, the locators removed (the ONE
	 * removed-set rule) and the before-image itself — the `refresh_data`
	 * perform's change trigger reads it (observers.ts / refresh_data.ts
	 * observedValueChanged: an unchanged re-save must not clear). A REPLAYED
	 * entry carries no before-image when the original verdict was "changed"
	 * (undefined reads as changed — StoredChange), and the saved addresses as
	 * its before-image when it was not.
	 */
	changes: { tipo: string; saved: unknown[]; removed: unknown[]; before?: unknown[] }[];
	selfRecompute: string[];
	/** A verbatim birth: its record's covered-slot recomputes leave its stamps alone. */
	verbatim: boolean;
	/**
	 * The declaration's kind, handed to propagation as the change's ORIGIN
	 * (observers.ts ObservedChange.origin): the `refresh_data` clear fires from a
	 * component save (`keys`) and never from a whole-record write.
	 */
	origin: LedgerObserved['kind'];
	/**
	 * Every component tipo this write TOUCHED on its record — the declared
	 * changes' tipos plus the door's touched keys (an unobserved key the save
	 * wrote too). Marked on the guard's `written` set AT ENQUEUE
	 * (writtenSlotKey): a slot the operation wrote itself is never cleared by a
	 * `refresh_data` edge drained later in the same transaction.
	 */
	written: string[];
	/**
	 * A step the operation's inline bound left to the background (THE DEFERRED
	 * STEPS): the drain runs THIS and nothing else — `changes` and
	 * `selfRecompute` are empty.
	 */
	deferred?: DeferredStepPayload;
	actor: number;
	now: Date;
	receipt: WriteReceipt | undefined;
}

/** A deferred step as stored: its target is the row's own (LedgerEntry.target). */
type DeferredStepPayload = Pick<CascadeStep, 'kind' | 'observerTipo' | 'depth' | 'chain'>;

/** The address a guard's `verbatim` set is keyed by (observers.ts reads the same shape). */
export function verbatimAddress(sectionTipo: string, sectionId: number): string {
	return `${sectionTipo}|${String(sectionId)}`;
}

/** The key a guard's `written` set holds per slot (observers.ts applyRefreshDataClear reads the same shape). */
export function writtenSlotKey(tipo: string, sectionTipo: string, sectionId: number): string {
	return `${tipo}|${sectionTipo}|${String(sectionId)}`;
}

/** Transaction-memo key of the one CascadeGuard a transaction's entries share. */
const LEDGER_GUARD = Symbol('obligation_ledger.guard');

/**
 * Locators present BEFORE a write and absent after it, identified by the RECORD
 * they point at (section_tipo + section_id) — dataframe frames (dd490) excluded,
 * they are pairing records, not edges. Keyed on the target, NEVER on the item
 * id: an `update` that retargets a locator keeps its id, so an id-keyed diff
 * would see neither the old target leaving nor the new one arriving.
 *
 * THE ONE RULE (it moved here from tool_time_machine's restore_common.ts, and
 * the save door's own copy retired): every door's removed set is computed here,
 * from the before-image the chokepoint read under the row lock.
 */
export function removedLocators(before: readonly unknown[], after: unknown): unknown[] {
	if (before.length === 0) return [];
	const afterKeys = edgeTargetKeys(after);
	const removed: unknown[] = [];
	const seen = new Set<string>();
	for (const entry of before) {
		const entryKey = edgeTargetKey(entry);
		if (entryKey === null || afterKeys.has(entryKey) || seen.has(entryKey)) continue;
		seen.add(entryKey);
		removed.push(entry);
	}
	return removed;
}

/** The record an EDGE locator points at (`section_tipo|section_id`); null for a non-locator or a dd490 frame. */
function edgeTargetKey(entry: unknown): string | null {
	if (entry === null || typeof entry !== 'object') return null;
	const locator = entry as { section_tipo?: unknown; section_id?: unknown; type?: unknown };
	if (typeof locator.section_tipo !== 'string' || locator.section_id === undefined) return null;
	if (locator.type === DATAFRAME_RELATION_TYPE) return null;
	return `${locator.section_tipo}|${String(locator.section_id)}`;
}

/** {@link edgeTargetKey} of every entry of a value (a non-array value has none). */
function edgeTargetKeys(value: unknown): Set<string> {
	const keys = new Set<string>();
	for (const entry of Array.isArray(value) ? value : []) {
		const entryKey = edgeTargetKey(entry);
		if (entryKey !== null) keys.add(entryKey);
	}
	return keys;
}

/**
 * Does any DISPATCHABLE subscription observe `tipo`? The registry's own
 * predicate (a subscription with a server block): a client-only observer never
 * fires on the server, so a key it alone observes needs no entry — and no
 * before-image read.
 */
export async function isObservedTipo(tipo: string): Promise<boolean> {
	const { entryServerBlock, getObserverSubscriptions } = await import(
		'../section/record/observer_subscriptions.ts'
	);
	const subscriptions = await getObserverSubscriptions(tipo);
	return subscriptions.some((subscription) => entryServerBlock(subscription.entry) !== undefined);
}

/** A stored key value as an item list (`[]` when absent or not an array). */
function asItems(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

/**
 * A whole record's EDGES as key changes — the `relation` column only. A birth
 * or a death changes which records this one points at, and those targets'
 * mirrors are what must recompute; a literal value names no record, and
 * dispatching every literal observer of a record on its birth/death (a history
 * row per component_info target) is not what a delete or a clone ever did.
 */
function recordEdges(
	columns: Readonly<Record<string, unknown>>,
	side: 'before' | 'after',
): KeyChange[] {
	const bag = columns.relation;
	if (bag === null || typeof bag !== 'object' || Array.isArray(bag)) return [];
	return Object.entries(bag as Record<string, unknown>).map(([tipo, value]) => ({
		column: 'relation',
		tipo,
		before: side === 'before' ? asItems(value) : [],
		after: side === 'after' ? asItems(value) : [],
	}));
}

/**
 * The declaration's key changes, whatever its kind. A birth's COVERED slots
 * (its selfRecompute — an undelete writes the snapshot's mirror back, a past
 * derivation) are never edges: propagated, a phantom referencer would reach the
 * mirror's own observers as truth. Their recompute's hop is what tells them.
 */
function declaredChanges(observed: ObservedDeclaration): readonly KeyChange[] {
	switch (observed.kind) {
		case 'keys':
		case 'replace':
			return observed.changes;
		case 'birth': {
			const derived = new Set(observed.selfRecompute ?? []);
			return recordEdges(observed.columns, 'after').filter((edge) => !derived.has(edge.tipo));
		}
		case 'death':
			return recordEdges(observed.columns, 'before');
		default:
			return [];
	}
}

/** A declaration the ledger enqueues (`none` / `cascade-owned` never reach it). */
type LedgerObserved = Exclude<ObservedDeclaration, { kind: 'none' } | { kind: 'cascade-owned' }>;

/** Build the entry: the OBSERVED keys only, each with its saved/removed halves. */
async function buildEntry(
	target: RecordWriteTarget,
	observed: LedgerObserved,
	receipt: WriteReceipt | undefined,
	touched: readonly string[],
): Promise<LedgerEntry> {
	return {
		target,
		changes: await observedKeyChanges(observed),
		selfRecompute: selfRecomputeSlots(observed),
		verbatim: isVerbatimDeclaration(observed),
		origin: observed.kind,
		written: [...new Set([...touched, ...declaredTipos(observed)])],
		actor: observed.actor,
		now: observed.now ?? new Date(),
		receipt,
	};
}

/**
 * Every component tipo the declaration says the write touched — the changes'
 * tipos (a per-key save, a replace), or every key of every column bag a birth
 * carries. A death and a recompute write no slot of their own.
 */
function declaredTipos(observed: LedgerObserved): string[] {
	switch (observed.kind) {
		case 'keys':
		case 'replace':
			return observed.changes.map((change) => change.tipo);
		case 'birth':
			return columnBagTipos(observed.columns);
		default:
			return [];
	}
}

/** The keys of every column that is a bag (`relation`, `string`, …) of a whole-record payload. */
function columnBagTipos(columns: Readonly<Record<string, unknown>>): string[] {
	const tipos: string[] = [];
	for (const bag of Object.values(columns)) {
		if (bag === null || typeof bag !== 'object' || Array.isArray(bag)) continue;
		tipos.push(...Object.keys(bag as Record<string, unknown>));
	}
	return tipos;
}

/** The declared changes on OBSERVED tipos, one per tipo (a key is observed by tipo, whatever column holds it). */
async function observedKeyChanges(observed: LedgerObserved): Promise<LedgerEntry['changes']> {
	const changes: LedgerEntry['changes'] = [];
	const seen = new Set<string>();
	for (const change of declaredChanges(observed)) {
		if (seen.has(change.tipo)) continue;
		seen.add(change.tipo);
		if (!(await isObservedTipo(change.tipo))) continue;
		changes.push({
			tipo: change.tipo,
			saved: [...change.after],
			removed: removedLocators(change.before, change.after),
			before: [...change.before],
		});
	}
	return changes;
}

/** The covered slots the write itself recomputes (never propagated — see DERIVED). */
function selfRecomputeSlots(observed: LedgerObserved): string[] {
	switch (observed.kind) {
		case 'replace':
		case 'birth':
			return [...(observed.selfRecompute ?? [])];
		case 'recompute':
			return [...observed.slots];
		default:
			return [];
	}
}

/** A birth/recompute declared verbatim writes its mirrors without modified stamps. */
function isVerbatimDeclaration(observed: LedgerObserved): boolean {
	return (observed.kind === 'birth' || observed.kind === 'recompute') && observed.verbatim === true;
}

/** A fresh root guard (the propagation's own root shape, one chain label). */
function rootGuard(label: string): CascadeGuard {
	return {
		depth: 0,
		maxDepth: MAX_CASCADE_DEPTH,
		visited: new Set(),
		recomputed: new Set(),
		verbatim: new Set(),
		written: new Set(),
		chain: [label],
	};
}

/**
 * The ONE guard every entry of the ambient transaction shares (see DEDUP).
 *
 * VERBATIM. A verbatim birth (the bulk revert's undelete) marks its record on
 * this guard AT ENQUEUE, not at drain: entries drain in queue order, so a
 * referencer undeleted in the same transaction and queued FIRST reaches the
 * record's mirror through its own propagation before the record's own entry
 * drains. Every recompute of a marked record's covered slot in this transaction
 * — whichever entry reaches it — then writes the mirror without the modified
 * stamps (observers.ts recomputeMirrorAndHop). LIMIT, stated: a record undeleted
 * in one transaction and re-reached by a LATER transaction's drain (a referencer
 * undeleted separately) is stamped by that recompute like any live record.
 */
async function transactionGuard(): Promise<CascadeGuard> {
	const memo = getTransactionMemo();
	const existing = memo?.get(LEDGER_GUARD) as CascadeGuard | undefined;
	if (existing !== undefined) return existing;
	const guard = rootGuard('ledger:transaction');
	memo?.set(LEDGER_GUARD, guard);
	return guard;
}

/**
 * Every kind an ObservedDeclaration may carry — the runtime twin of the type,
 * EXHAUSTIVE by construction (a Record over the union: a new kind that is not
 * listed here does not compile). Exported for ONE reader: the gate that holds
 * the kernel's origin set (section/record/refresh_data.ts OBSERVED_CHANGE_ORIGINS)
 * equal to these kinds minus the two that never reach propagation, plus 'hop'.
 */
export const DECLARATION_KINDS: Readonly<Record<ObservedDeclaration['kind'], true>> = {
	keys: true,
	replace: true,
	birth: true,
	recompute: true,
	death: true,
	'cascade-owned': true,
	none: true,
};

/**
 * REFUSE a write that declared no observer change. The type makes `observed`
 * required, but a caller the compiler does not see (plain JS, an `as never`
 * cast, a stale call site outside a type-checked commit) would otherwise reach
 * `observed.kind` as a bare TypeError AFTER its row landed — a crash that names
 * nothing. This names the door, before the hook fans anything out.
 */
export function assertObservedDeclared(
	target: RecordWriteTarget,
	observed: unknown,
	door: string,
): asserts observed is ObservedDeclaration {
	const kind =
		observed !== null && typeof observed === 'object'
			? (observed as { kind?: unknown }).kind
			: undefined;
	if (typeof kind === 'string' && Object.hasOwn(DECLARATION_KINDS, kind)) return;
	throw new DedaloError('internal.invariant', {
		message: `obligation ledger: the write door '${door}' called the post-write hook on ${target.sectionTipo}/${String(target.sectionId)} without an observer declaration (\`observed\`) — every writer states WHAT changed, or \`{ kind: 'none', reason }\`; an undeclared write would leave every mirror it feeds stale`,
		coordinates: {
			table: target.table,
			section_tipo: target.sectionTipo,
			section_id: target.sectionId,
		},
	});
}

/**
 * Record one write's observer obligation. Called by `afterRecordWrite` (and by
 * the record delete for the record it removes); drains after COMMIT, or inline
 * when no transaction is ambient.
 */
export async function enqueueObservedChange(
	target: RecordWriteTarget,
	observed: ObservedDeclaration,
	receipt?: WriteReceipt,
	/** The door's touched keys (record_write.ts RecordWriteObligations.touchedKeys) — see LedgerEntry.written. */
	touched: readonly string[] = [],
): Promise<void> {
	assertObservedDeclared(target, observed, 'enqueueObservedChange');
	if (observed.kind === 'none' || observed.kind === 'cascade-owned') return;
	const entry = await buildEntry(target, observed, receipt, touched);
	if (isInTransaction()) {
		// Past the budget: the row alone, marked and drained by the group (RCY-236).
		if (!(await spilledPastBudget(entry))) await queueInTransaction(entry);
		return;
	}
	const guard = markEntry(entry, rootGuard(`ledger:${target.sectionTipo}/${target.sectionId}`));
	if (!owesPropagation(entry)) return;
	await settleEntry(entry, guard, { ...(await persistInline(entry)), attempts: 1 });
	await handDeferredSteps(guard, entry.actor);
}

/**
 * An in-memory entry of the ambient transaction. The guard is marked for EVERY
 * declared write, propagating or not: a save of an unobserved slot (the
 * milestone alone) must still shield that slot from a refresh_data clear
 * drained later in the same transaction. The drain is registered FIRST (a
 * closed lane refuses before any row is written), the row second: a failed
 * insert throws into the caller's transaction, whose rollback discards the
 * registration with it.
 */
async function queueInTransaction(entry: LedgerEntry): Promise<void> {
	const guard = await transactionGuard();
	// SEC7-109: queue guard.verbatim / guard.written marking onto the savepoint-reversible
	// preDrain commit lane so ROLLBACK TO SAVEPOINT discards rolled-back marks AND all
	// surviving marks apply before any settleEntry action runs.
	if (
		!registerCommitMark(() => {
			markSlots(guard, entry);
		})
	) {
		refuseClosedLane(entry.target);
	}
	if (!owesPropagation(entry)) return;
	const durable: DurableTask = { taskId: undefined, attempts: 1 };
	queueOnCommit(entry, guard, durable);
	Object.assign(durable, await persistEntry(entry, await transactionGroup()));
}

/** An entry with no observed change and no covered slot to recompute drains nothing. */
function owesPropagation(entry: LedgerEntry): boolean {
	return entry.changes.length > 0 || entry.selfRecompute.length > 0;
}

/**
 * An entry marks the guard it drains under AT ENQUEUE (see {@link transactionGuard}):
 * a verbatim entry its record on `verbatim`, every entry the slots it wrote on
 * `written` (CascadeGuard.written — the refresh_data clear's self-write shield).
 */
function markEntry(entry: LedgerEntry, guard: CascadeGuard): CascadeGuard {
	return markSlots(guard, entry);
}

/** What an entry marks on its guard: its record, whether verbatim, the slots it wrote. */
interface EntryMarks {
	target: { sectionTipo: string; sectionId: number };
	verbatim: boolean;
	written: readonly string[];
}

/** {@link markEntry} over the marking fields alone (a replay marks a whole group from its listing). */
function markSlots(guard: CascadeGuard, marks: EntryMarks): CascadeGuard {
	const { sectionTipo, sectionId } = marks.target;
	if (marks.verbatim) guard.verbatim?.add(verbatimAddress(sectionTipo, sectionId));
	guard.written ??= new Set();
	guard.writtenByRecord ??= new Map();
	const address = verbatimAddress(sectionTipo, sectionId);
	const known = guard.writtenByRecord.get(address) ?? [];
	known.push(...newlyWritten(guard.written, marks));
	guard.writtenByRecord.set(address, known);
	return guard;
}

/** Add an entry's written slots to `written`; answers the tipos it did not hold yet. */
function newlyWritten(written: Set<string>, marks: EntryMarks): string[] {
	const { sectionTipo, sectionId } = marks.target;
	return marks.written.filter((tipo) => {
		const slot = writtenSlotKey(tipo, sectionTipo, sectionId);
		if (written.has(slot)) return false;
		written.add(slot);
		return true;
	});
}

/** Queue the entry's drain on the ambient transaction's commit-only lane. */
function queueOnCommit(entry: LedgerEntry, guard: CascadeGuard, durable: DurableTask): void {
	const target = entry.target;
	// The spill MARKER goes first, once per transaction (see the budget header).
	const spill = spillState();
	const queued =
		registerCommitActionOnce(LEDGER_MARKER, () => markSpilled(guard, spill)) &&
		registerCommitAction(async () => {
			if (unshielded(spill)) return;
			await settleEntry(entry, guard, durable);
		}) &&
		registerCommitTail(LEDGER_DEFERRED_HANDOFF, () => handDeferredSteps(guard, entry.actor));
	if (!queued) refuseClosedLane(target);
}

/**
 * The transaction SPILLED and its marker FAILED (RCZ-107): the guard lacks every
 * spilled row's written / verbatim marks, so ANY drain on it — the in-memory
 * ones too, not only the group's — could clear a slot a spilled write wrote or
 * re-stamp a record a spilled write restored verbatim. Fail closed: the entry's
 * own dd1604 row (in-tx, always recorded) stays pending for the boot replay,
 * which marks the whole group first. The marker already logged and counted it.
 */
function unshielded(spill: SpillState): boolean {
	return spill.group !== undefined && spill.marked !== true;
}

/**
 * The ambient handle is present but its commit lane already settled: a LEAKED
 * CONTINUATION (an unawaited write that outlived its withTransaction). Running
 * the drain here would run it inside a transaction that no longer exists;
 * dropping it would lose the obligation silently. Neither — the write is
 * refused loudly.
 */
function refuseClosedLane(target: RecordWriteTarget): never {
	throw new DedaloError('internal.invariant', {
		message: `obligation ledger: the commit lane of the ambient transaction is closed — a write to ${target.sectionTipo}/${target.sectionId} ran after its withTransaction settled (a leaked continuation); its observer obligation cannot be queued`,
		coordinates: {
			table: target.table,
			section_tipo: target.sectionTipo,
			section_id: target.sectionId,
		},
	});
}

/**
 * DRAIN one entry, outside any transaction: propagate every observed key's
 * change (with the before-image's removed set), then recompute every covered
 * observer slot the write pinned. Never rethrows (see FAILURE).
 */
async function drainEntry(entry: LedgerEntry, guard: CascadeGuard): Promise<void> {
	const sink = guard.failures;
	const { propagateToObservers, recomputeMirrorAndHop } = await import(
		'../section/record/observers.ts'
	);
	const { sectionTipo, sectionId } = entry.target;
	if (entry.deferred !== undefined) {
		await drainDeferredStep(entry, { ...entry.deferred, sectionTipo, sectionId }, guard);
		return;
	}
	for (const change of entry.changes) {
		try {
			const data = await propagateToObservers(
				change.tipo,
				sectionTipo,
				sectionId,
				{
					saved: change.saved,
					removed: change.removed,
					before: change.before,
					origin: entry.origin,
				},
				entry.actor,
				entry.now,
				guard,
			);
			entry.receipt?.observersData.push(...data);
		} catch (error) {
			console.error(
				`[obligation_ledger] propagation of '${change.tipo}' @ ${sectionTipo}/${String(sectionId)} failed — the mirrors are stale until observer_reconcile:`,
				error,
			);
			incrementCounter('observers_propagation_failed');
			sink?.push(failureSentence(`propagation of '${change.tipo}'`, error));
		}
	}
	for (const observerTipo of entry.selfRecompute) {
		try {
			// ALWAYS hop: no write declared this slot (a restore, a birth, a replace
			// never propagate a covered slot), so its recompute's hop is the ONLY way
			// its own observers learn its value — also when the recompute finds the
			// written value already true and writes nothing (an undelete whose
			// snapshot mirror is still truth: the delete's death told those
			// observers the record was gone).
			await recomputeMirrorAndHop(
				observerTipo,
				sectionTipo,
				sectionId,
				entry.actor,
				entry.now,
				guard,
				'always',
			);
		} catch (error) {
			console.error(
				`[obligation_ledger] recompute of the covered slot '${observerTipo}' @ ${sectionTipo}/${String(sectionId)} failed — the mirror is stale until observer_reconcile:`,
				error,
			);
			incrementCounter('observers_propagation_failed');
			sink?.push(failureSentence(`recompute of '${observerTipo}'`, error));
		}
	}
}

// ---------------------------------------------------------------------------
// DURABLE OBLIGATIONS (RCD-24 — see DURABLE in the header)
// ---------------------------------------------------------------------------

/** The dd1604 row an entry is recorded in, and the attempts its drain spends. */
interface DurableTask {
	/** Set once the row is written (after the commit registration, see enqueue). */
	taskId: number | undefined;
	/** Attempts INCLUDING the drain about to run (a live drain's = 1; a replay's = what its claim counted). */
	attempts: number;
	/** The payload the drain recomputes from — the settle's fence (pending_task_store settlePendingTask). */
	payload?: ObligationPayload;
}

/**
 * An observed change as STORED — ADDRESSES and the verdict, NEVER A VALUE
 * (RCD-24 review: a dd1604 record is read back through the ordinary section
 * read, and a literal's before/after is the CONTENT of a record the reader may
 * not read). The owner's pointer law (inverse relations: every pointer is
 * shown, only content withheld) admits the locators: they are what the
 * propagation needs (observers.ts asTargets — the saved / removed targets). The
 * one consumer of a value, the `refresh_data` trigger, gets the ORIGINAL
 * verdict instead (`unchanged`, refresh_data.ts observedValueChanged at
 * persist). Every recompute reads truth.
 */
interface StoredChange {
	tipo: string;
	saved: StoredAddress[];
	removed: StoredAddress[];
	/** The refresh_data trigger's verdict at the original write (false = changed). */
	unchanged: boolean;
}

/** A stored locator's ADDRESS fields — nothing else of the item. */
interface StoredAddress {
	section_tipo: string;
	section_id: unknown;
	type?: unknown;
	from_component_tipo?: unknown;
}

/** The address fields a stored change keeps (type: a dd490 frame is no edge). */
const ADDRESS_FIELDS = ['section_tipo', 'section_id', 'type', 'from_component_tipo'] as const;

/** The ADDRESSES of a value (its locator-shaped items, projected); literals carry none. */
function addressesOf(items: readonly unknown[]): StoredAddress[] {
	return items.filter(isLocatorShaped).map(addressOf);
}

/** A locator-shaped item: an object naming a section_tipo and a section_id. */
function isLocatorShaped(item: unknown): item is Record<string, unknown> {
	if (item === null || typeof item !== 'object') return false;
	const locator = item as Record<string, unknown>;
	return typeof locator.section_tipo === 'string' && locator.section_id !== undefined;
}

/** A locator projected to its address fields. */
function addressOf(locator: Record<string, unknown>): StoredAddress {
	const address: Record<string, unknown> = {};
	for (const field of ADDRESS_FIELDS) {
		if (locator[field] !== undefined) address[field] = locator[field];
	}
	return address as unknown as StoredAddress;
}

/** A change as stored (see {@link StoredChange}). Exported for the gate. */
export async function storedChangeOf(
	change: LedgerEntry['changes'][number],
): Promise<StoredChange> {
	const { observedValueChanged } = await import('../section/record/refresh_data.ts');
	return {
		tipo: change.tipo,
		saved: addressesOf(change.saved),
		removed: addressesOf(change.removed),
		unchanged: !observedValueChanged(change),
	};
}

/**
 * A stored change as a ledger change: the addresses, and a before-image that
 * reproduces the original verdict — none (= changed) or the saved addresses
 * themselves (= unchanged; removed is empty then by construction).
 */
function changeOfStored(stored: StoredChange): LedgerEntry['changes'][number] {
	return {
		tipo: stored.tipo,
		saved: [...stored.saved],
		removed: [...stored.removed],
		...(stored.unchanged ? { before: [...stored.saved] } : {}),
	};
}

/** What a dd1604 `observer_obligation` payload carries (everything but the receipt — and no value). */
interface ObligationPayload {
	v: 2;
	/** The original transaction (pg_current_xact_id) — one replay guard per group. */
	group: string;
	target: RecordWriteTarget;
	changes: StoredChange[];
	selfRecompute: string[];
	verbatim: boolean;
	origin: LedgerEntry['origin'];
	written: string[];
	/** Present on a deferred step's row only (LedgerEntry.deferred). */
	deferred?: DeferredStepPayload;
	actor: number;
	/** ISO instant of the write (LedgerEntry.now). */
	now: string;
	/**
	 * The Time Machine high-water id when the obligation was recorded (inside
	 * the write's transaction, its own TM rows included — time_machine.ts
	 * timeMachineHighWater, RCZ-078). The replay's refresh_data probe asks for
	 * a slot row ABOVE it. Absent (a row recorded before RCZ-078) = 0: any TM row
	 * of the slot supersedes the replayed clear — the side that keeps a value.
	 */
	tmSince?: number;
	/**
	 * The writing request's IDENTITY, snapshotted (the job manager's pattern —
	 * media/jobs.ts JobRunScope): the principal (a plain userId / admin /
	 * developer triple) and both request languages. A replay drains under
	 * them, so a recompute that reads the ambient scope (the info widgets'
	 * lang / isAdmin) computes what the live drain would have. Absent = the
	 * write ran with no principal (a CLI / installer door).
	 */
	principal?: Principal;
	langs: RequestLangs;
}

/** Transaction-memo key of the transaction's group id. */
const LEDGER_GROUP = Symbol('obligation_ledger.group');

/** The ambient transaction's group id — its xid, read once per transaction. */
async function transactionGroup(): Promise<string> {
	const memo = getTransactionMemo();
	const known = memo?.get(LEDGER_GROUP) as string | undefined;
	if (known !== undefined) return known;
	const rows = (await sql.unsafe('SELECT pg_current_xact_id()::text AS xid', [])) as {
		xid: string;
	}[];
	const group = `xid:${String(rows[0]?.xid)}`;
	memo?.set(LEDGER_GROUP, group);
	return group;
}

/** A group of one: a write with no transaction. */
function inlineGroup(): string {
	return `inline:${crypto.randomUUID()}`;
}

/** The ambient principal as a plain triple (no live reference stored), or nothing. */
function principalSnapshot(): { principal?: Principal } {
	const principal = currentPrincipal();
	if (principal === undefined) return {};
	return {
		principal: {
			userId: principal.userId,
			isGlobalAdmin: principal.isGlobalAdmin,
			isDeveloper: principal.isDeveloper,
		},
	};
}

/** Write the entry's dd1604 row (inside the ambient transaction, when there is one): its id + the payload stored. */
async function persistEntry(
	entry: LedgerEntry,
	group: string,
): Promise<{ taskId: number; payload: ObligationPayload }> {
	const payload = await entryPayload(entry, group, await timeMachineHighWater());
	const taskId = await store.insertPendingTask(obligationTask(entry, payload));
	return { taskId, payload };
}

/** The stored payload of an entry (its changes resolved, the request identity snapshotted). */
async function entryPayload(
	entry: LedgerEntry,
	group: string,
	tmSince: number,
): Promise<ObligationPayload> {
	const changes: StoredChange[] = [];
	for (const change of entry.changes) changes.push(await storedChangeOf(change));
	return {
		v: 2,
		group,
		target: entry.target,
		changes,
		selfRecompute: entry.selfRecompute,
		verbatim: entry.verbatim,
		origin: entry.origin,
		written: entry.written,
		...(entry.deferred === undefined ? {} : { deferred: entry.deferred }),
		actor: entry.actor,
		now: entry.now.toISOString(),
		tmSince,
		...principalSnapshot(),
		langs: { applicationLang: currentApplicationLang(), dataLang: currentDataLang() },
	};
}

/** The dd1604 task an entry's row is. */
function obligationTask(entry: LedgerEntry, payload: ObligationPayload): store.NewPendingTask {
	return {
		kind: OBSERVER_OBLIGATION_KIND,
		target: { sectionTipo: entry.target.sectionTipo, sectionId: entry.target.sectionId },
		payload,
		actor: entry.actor,
		now: entry.now,
	};
}

/**
 * The row of an entry with NO transaction. Its record write has already
 * autocommitted, so a failed insert (a database 0016 has not reached, a lost
 * connection) must not take its propagation with it: the entry still drains in
 * memory (as before RCD-24), loudly and counted `observers_obligation_unrecorded`
 * — never an error answered for a write that committed. undefined = no row.
 */
async function persistInline(
	entry: LedgerEntry,
): Promise<{ taskId: number; payload: ObligationPayload } | { taskId: undefined }> {
	try {
		return await persistEntry(entry, inlineGroup());
	} catch (error) {
		console.error(
			`[obligation_ledger] recording the obligation of ${entry.target.sectionTipo}/${String(entry.target.sectionId)} (no transaction, write committed) failed — it drains in memory only, a restart before it settles loses it:`,
			error,
		);
		incrementCounter('observers_obligation_unrecorded');
		return { taskId: undefined };
	}
}

/** How one durable drain ended. */
type SettleOutcome =
	/** The drain left no failure and its row is gone (or it had none). */
	| 'settled'
	/** The drain failed; the row records it (attempts, last error). */
	| 'failed'
	/** The row could not be deleted / updated: it stays as it was, replayed again. */
	| 'unsettled';

/**
 * The work running now (process liveness — awaitObligationDrains): every
 * durable drain, AND a boot replay as one unit — between two of its rows no
 * drain is in flight, and a shutdown that saw an empty set there would close
 * the pool under the next claim.
 */
const inFlightDrains = new Set<Promise<unknown>>();

/**
 * The groups THIS process began to drain and left: a cancelled or timed-out job, a
 * page that could not be read, a marker that failed ({@link reportGroupLeft}), a
 * replay that left a row unsettled ({@link replayListedGroup}, RDA-1633). Their
 * rows still carry this live process's owner stamp, so no peer lists them; the
 * serving sweep takes them from here ({@link adoptOrphanedObligations}, RDA-629).
 * Gone with the process, whose lease then frees the same rows to a peer.
 */
const leftGroups = new Set<string>();

/** Track `work` in {@link inFlightDrains} while it runs. */
function tracked<T>(work: Promise<T>): Promise<T> {
	const run: Promise<T> = work.finally(() => inFlightDrains.delete(run));
	inFlightDrains.add(run);
	return run;
}

/**
 * DRAIN and SETTLE one durable entry: drain it with a failure sink on the guard
 * (CascadeGuard.failures — entries of one guard drain one after another, so the
 * sink is this entry's alone), then delete its row when nothing failed, or
 * record the failure. Never rethrows (a settle that cannot reach the table is
 * logged and counted; the row stays for the next boot). Tracked while it runs.
 */
function settleEntry(
	entry: LedgerEntry,
	guard: CascadeGuard,
	durable: DurableTask,
): Promise<SettleOutcome> {
	return tracked(drainAndSettle(entry, guard, durable));
}

/** {@link settleEntry}'s work. */
async function drainAndSettle(
	entry: LedgerEntry,
	guard: CascadeGuard,
	durable: DurableTask,
): Promise<SettleOutcome> {
	const failures: string[] = [];
	guard.failures = failures;
	try {
		await drainEntry(entry, guard);
		// BEFORE this entry's own row goes: a process that dies between the two
		// replays the entry, never loses what it deferred.
		await recordDeferredSteps(guard, entry.actor, entry.now);
	} finally {
		guard.failures = undefined;
	}
	return settleTask(durable, failures, entry);
}

/** Delete a settled task's row, or record its failure (see settleEntry). */
async function settleTask(
	durable: DurableTask,
	failures: readonly string[],
	entry: LedgerEntry,
): Promise<SettleOutcome> {
	const taskId = durable.taskId;
	const verdict: SettleOutcome = failures.length === 0 ? 'settled' : 'failed';
	if (taskId === undefined) return verdict;
	try {
		const settle = await store.settlePendingTask(
			taskId,
			durable.payload,
			durable.attempts,
			drainOutcome(failures),
		);
		return settle.result === 'carried' ? reportCarried(taskId) : countSettle(verdict, settle);
	} catch (error) {
		console.error(
			`[obligation_ledger] settling pending task ${taskId} (${entry.target.sectionTipo}/${String(entry.target.sectionId)}) failed — it stays pending and is replayed by the next boot:`,
			error,
		);
		incrementCounter('observers_obligation_settle_failed');
		return 'unsettled';
	}
}

/** What the drain asks its settle: delete the done task, or record the failures. */
function drainOutcome(failures: readonly string[]): store.PendingTaskDrainOutcome {
	return failures.length === 0
		? { kind: 'done' }
		: { kind: 'failed', lastError: failures.join(' | '), now: new Date() };
}

/**
 * A transform carried the task to a new address while this drain ran: that
 * address was never recomputed — the row stays for the next replay, its attempt
 * given back (pending_task_store settlePendingTask).
 */
function reportCarried(taskId: number): SettleOutcome {
	console.warn(
		`[obligation_ledger] pending task ${taskId} was carried by an update transform during its drain — left for the next replay`,
	);
	incrementCounter('observers_obligation_carried_in_flight');
	return 'unsettled';
}

/** Count a settle the fence let through: a failed drain, and an abandoned one at the bound. */
function countSettle(verdict: SettleOutcome, settle: store.PendingTaskSettle): SettleOutcome {
	if (verdict === 'settled') return verdict;
	incrementCounter('observers_obligation_failed');
	if (settle.result === 'recorded' && settle.state === 'failed')
		incrementCounter('observers_obligation_abandoned');
	return verdict;
}

/**
 * GRACEFUL SHUTDOWN: wait for the drains in flight — a boot replay included,
 * which stops claiming rows once its `stopping` answers true — up to
 * `deadline` (epoch ms). Returns how many were still running at the deadline:
 * their rows stay in dd1604 and the next boot replays them, so a short grace
 * loses nothing.
 */
export async function awaitObligationDrains(deadline: number): Promise<number> {
	while (inFlightDrains.size > 0 && Date.now() < deadline) {
		const remaining = Math.max(0, deadline - Date.now());
		await Promise.race([
			Promise.allSettled([...inFlightDrains]),
			new Promise((resolve) => setTimeout(resolve, remaining)),
		]);
	}
	return inFlightDrains.size;
}

/**
 * A replayed row's payload as a ledger entry (no receipt: nobody awaits it).
 * Stamped at the DRAIN, not at the stored write (RCX-104,
 * WC-2026-11-30-replay-stamps-drain-time): every derived write the replay makes
 * — a mirror value, the target's modified date (dd201), its TM rows — happens
 * now, so a target edited after the original save never has its modified date
 * or its history moved backwards. The actor stays the original writer's; the
 * stored instant reaches only the refresh_data probe (replayGuardFor).
 */
function entryOfPayload(payload: ObligationPayload): LedgerEntry {
	return {
		target: payload.target,
		changes: payload.changes.map(changeOfStored),
		selfRecompute: payload.selfRecompute,
		verbatim: payload.verbatim,
		origin: payload.origin,
		written: payload.written,
		...(payload.deferred === undefined ? {} : { deferred: payload.deferred }),
		actor: payload.actor,
		now: new Date(),
		receipt: undefined,
	};
}

/** Is a stored payload one this version writes? (A foreign shape is left, loudly.) */
function isObligationPayload(value: unknown): value is ObligationPayload {
	if (value === null || typeof value !== 'object') return false;
	const payload = value as Partial<ObligationPayload>;
	return payload.v === 2 && hasObligationShape(payload) && isRequestLangs(payload.langs);
}

/** The v2 payload's addressing fields: its group, its target, its changes. */
function hasObligationShape(payload: Partial<ObligationPayload>): boolean {
	return (
		typeof payload.group === 'string' &&
		typeof payload.target?.sectionTipo === 'string' &&
		Array.isArray(payload.changes)
	);
}

/** Does a stored payload carry both request languages? */
function isRequestLangs(langs: Partial<RequestLangs> | undefined): boolean {
	return typeof langs?.dataLang === 'string' && typeof langs.applicationLang === 'string';
}

/** One replayable row, decoded. */
interface ReplayItem {
	taskId: number;
	attempts: number;
	payload: ObligationPayload;
}

/** What a boot replay did. */
export interface ObligationReplayOutcome {
	/** Rows drained clean and deleted. */
	replayed: number;
	/** Rows whose drain failed again, or whose attempts were already spent (a drain that died). */
	failed: number;
	/** Rows drained whose row could not be settled (still in the table, replayed again). */
	unsettled: number;
	/** Rows whose payload this version cannot read (left untouched). */
	unreadable: number;
	/** Rows left unclaimed because the process began to stop. */
	stopped: number;
	/**
	 * Rows whose CLAIM was lost (RCY-144): another live drain owns them, or they
	 * moved on since the listing — left untouched, never drained twice.
	 */
	skipped: number;
}

/** Payloads loaded per query while a group replays (a bulk transaction's group is large). Exported for the gate. */
export const REPLAY_PAGE = 200;

/**
 * BOOT REPLAY: drain every replayable `observer_obligation` row a previous
 * process left (ids up to `highWater` — pending_task_store.ts
 * pendingTaskHighWater, read BEFORE the listener binds, so this process's own
 * rows are never taken for orphans). The rows are read as (id, group,
 * marks) first; payloads load per group in pages of REPLAY_PAGE. One shared
 * guard per original transaction, EVERY entry of the group marked before its
 * first drain (verbatim/written — as at enqueue), entries in write order, under the
 * writer's identity. Each row is claimed first (state `running`, attempt
 * counted). `stopping` is asked before every claim: a stopping process leaves
 * the rest for the next boot. The whole replay is tracked by
 * awaitObligationDrains. Never throws for one row.
 */
export function replayPendingObligations(
	highWater: number,
	stopping: () => boolean = () => false,
): Promise<ObligationReplayOutcome> {
	return tracked(replayAll(highWater, stopping));
}

/**
 * ADOPT the rows another process left (RDA-165): the boot replay, for a server
 * that is already running and limited to the rows of an owner whose liveness
 * lease is free. A write process that is not the web server — the stdio MCP
 * server above all, which its client ends seconds after a save — dies with its
 * deferred steps pending, and nothing would replay them until this server's
 * next start. A row with no owner (a drain that FAILED) stays with the boot
 * replay: re-running it on a timer would only spend its attempts.
 *
 * It also takes the groups this process itself left (RDA-629: a cancelled
 * background recompute must still converge while the server runs), and it first
 * re-takes this process's own lease when a database restart ended it (RDA-631): a
 * peer's sweep reads a lost lease as a dead process.
 *
 * A group leaves the list only when its replay settled every row, or it has no row
 * left; one whose replay threw, was stopped or left a row unsettled (a claim that
 * failed on a database error) stays listed for the next sweep (RDA-1633).
 */
export async function adoptOrphanedObligations(
	stopping: () => boolean = () => false,
): Promise<ObligationReplayOutcome> {
	await holdProcessLiveness();
	const left: ReadonlySet<string> = new Set(leftGroups);
	return tracked(replayAll(await store.pendingTaskHighWater(), stopping, { deadOrLeft: left }));
}

/** The payload fields a replay LISTS for every row: its group and what it marks. */
const REPLAY_LIST_FIELDS = ['group', 'target', 'verbatim', 'written'] as const;

/** One original transaction's rows: ids in write order, and their marks. */
interface ReplayGroupRows {
	ids: number[];
	marks: EntryMarks[];
}

/** A listed row's marks, or null when its fields are not a v2 payload's (it reads unreadable later). */
function marksOf(fields: Readonly<Record<string, unknown>>): EntryMarks | null {
	const target = fields.target as Partial<EntryMarks['target']> | null | undefined;
	if (typeof target?.sectionTipo !== 'string' || typeof target.sectionId !== 'number') return null;
	const written = Array.isArray(fields.written) ? fields.written.map(String) : [];
	return {
		target: { sectionTipo: target.sectionTipo, sectionId: target.sectionId },
		verbatim: fields.verbatim === true,
		written,
	};
}

/** The listed rows by original transaction (`task:<id>` for a row naming none), write order kept. */
function groupListedRows(rows: readonly ListedPendingTask[]): Map<string, ReplayGroupRows> {
	const groups = new Map<string, ReplayGroupRows>();
	for (const row of rows) {
		const key =
			typeof row.fields.group === 'string' ? row.fields.group : `task:${String(row.sectionId)}`;
		let group = groups.get(key);
		if (group === undefined) {
			group = { ids: [], marks: [] };
			groups.set(key, group);
		}
		group.ids.push(row.sectionId);
		const marks = marksOf(row.fields);
		if (marks !== null) group.marks.push(marks);
	}
	return groups;
}

/** A replay outcome with every count at zero. */
function emptyReplayOutcome(): ObligationReplayOutcome {
	return { replayed: 0, failed: 0, unsettled: 0, unreadable: 0, stopped: 0, skipped: 0 };
}

/** The groups of {@link leftGroups} a listing asked for: a sweep's, none at boot. */
function leftGroupsAsked(owners: store.ReplayableOwners): Iterable<string> {
	return owners === 'not_alive_elsewhere' ? [] : owners.deadOrLeft;
}

/** {@link replayPendingObligations}' work. */
async function replayAll(
	highWater: number,
	stopping: () => boolean,
	owners: store.ReplayableOwners = 'not_alive_elsewhere',
): Promise<ObligationReplayOutcome> {
	const outcome = emptyReplayOutcome();
	const rows = await listReplayableTasks(
		OBSERVER_OBLIGATION_KIND,
		highWater,
		REPLAY_LIST_FIELDS,
		owners,
	);
	const groups = groupListedRows(rows);
	for (const key of leftGroupsAsked(owners)) if (!groups.has(key)) leftGroups.delete(key);
	for (const [key, group] of groups) {
		if (stopping()) {
			outcome.stopped += group.ids.length;
			continue;
		}
		await replayListedGroup(key, group, outcome, stopping);
	}
	if (outcome.replayed > 0) incrementCounter('observers_obligation_replayed', outcome.replayed);
	return outcome;
}

/** Replay one listed group; one it leaves unfinished waits in {@link leftGroups} for the next sweep. */
async function replayListedGroup(
	key: string,
	group: ReplayGroupRows,
	outcome: ObligationReplayOutcome,
	stopping: () => boolean,
): Promise<void> {
	const before = outcome.unsettled + outcome.stopped;
	await replayGroup(key, group, outcome, stopping);
	if (outcome.unsettled + outcome.stopped > before) leftGroups.add(key);
	else leftGroups.delete(key);
}

/** Decode one page of rows; an unreadable payload is counted and left. */
async function readReplayPage(
	ids: readonly number[],
	outcome: ObligationReplayOutcome,
): Promise<ReplayItem[]> {
	const items: ReplayItem[] = [];
	for (const row of await store.loadPendingTasks(ids)) {
		if (isObligationPayload(row.payload)) {
			items.push({ taskId: row.sectionId, attempts: row.attempts, payload: row.payload });
			continue;
		}
		outcome.unreadable += 1;
		console.error(
			`[obligation_ledger] pending task ${row.sectionId}: unreadable observer_obligation payload — left in dd1604 for the operator`,
		);
	}
	return items;
}

/**
 * Run a replay under the WRITING request's snapshotted identity (principal +
 * langs — ObligationPayload). Every entry of a group came from one
 * transaction, so each row's payload speaks for its own drain.
 */
function inWriterScope<T>(payload: ObligationPayload, work: () => Promise<T>): Promise<T> {
	return runWithRequestContext(
		{
			...(payload.principal === undefined ? {} : { principal: payload.principal }),
			session: null,
			requestId: `obligation-replay:${payload.group}`,
			clientIp: '',
		},
		() => runWithRequestLangs(payload.langs, work),
	);
}

/**
 * Replay ONE original transaction's rows under one shared guard: EVERY row of
 * the group is marked first (from the listing — as enqueue marks every entry
 * of a transaction before COMMIT drains any), then the payloads load and drain
 * page by page. `stopping` is asked before every page and every claim.
 */
async function replayGroup(
	key: string,
	group: ReplayGroupRows,
	outcome: ObligationReplayOutcome,
	stopping: () => boolean,
): Promise<void> {
	const guard = await replayGuard(key);
	for (const marks of group.marks) markSlots(guard, marks);
	const actor = await replayPages(group.ids, guard, outcome, stopping);
	// AFTER THE LAST PAGE, as the live path's commit tail (RDA-641): the guard defers a
	// step once, so a job started between two pages could compute it before a later page
	// wrote its input, and nothing would owe it again. A stop hands nothing over — the
	// steps' rows are pending, for the next boot.
	if (actor !== undefined && !stopping()) await handDeferredSteps(guard, actor);
}

/** {@link replayGroup}'s pages; answers the last writer replayed. */
async function replayPages(
	ids: readonly number[],
	guard: CascadeGuard,
	outcome: ObligationReplayOutcome,
	stopping: () => boolean,
): Promise<number | undefined> {
	let actor: number | undefined;
	for (let start = 0; start < ids.length; start += REPLAY_PAGE) {
		if (stopping()) {
			outcome.stopped += ids.length - start;
			return actor;
		}
		const items = await readReplayPage(ids.slice(start, start + REPLAY_PAGE), outcome);
		await replayPage(items, guard, outcome, stopping);
		actor = items.at(-1)?.payload.actor ?? actor;
	}
	return actor;
}

/** Replay one decoded page of a group, each row in order (the group is already marked). */
async function replayPage(
	items: readonly ReplayItem[],
	guard: CascadeGuard,
	outcome: ObligationReplayOutcome,
	stopping: () => boolean,
): Promise<void> {
	for (const [index, item] of items.entries()) {
		if (stopping()) {
			outcome.stopped += items.length - index;
			return;
		}
		const settled = await inWriterScope(item.payload, () =>
			replayItem(item, entryOfPayload(item.payload), replayGuardFor(guard, item.payload)),
		);
		outcome[settled === 'settled' ? 'replayed' : settled] += 1;
	}
}

/** A replay's guard (CascadeGuard.replay: the refresh_data clear is TM-guarded). */
async function replayGuard(group: string): Promise<CascadeGuard> {
	const guard = rootGuard(`ledger:replay:${group}`);
	guard.replay = { sinceTmId: 0 };
	return guard;
}

/**
 * The group's guard, aimed at ONE row: its `replay.sinceTmId` is that row's
 * stored TM high-water (the refresh_data probe's question — was the slot
 * written after it? RCZ-078). Rows replay one at a time, so re-aiming the shared guard is safe.
 */
function replayGuardFor(guard: CascadeGuard, payload: ObligationPayload): CascadeGuard {
	guard.replay = { sinceTmId: tmSinceOf(payload) };
	return guard;
}

/** A payload's TM high-water: a finite non-negative integer, else 0 (never clears past a doubt). */
function tmSinceOf(payload: ObligationPayload): number {
	const since = payload.tmSince;
	return typeof since === 'number' && Number.isSafeInteger(since) && since > 0 ? since : 0;
}

/** How replaying ONE row ended: its settle, or `skipped` (the claim was lost). */
type ReplayItemOutcome = SettleOutcome | 'skipped';

/**
 * Replay ONE row, CLAIMED by compare-and-set (pending_task_store
 * claimPendingTask — RCY-144): a row whose attempts are already spent (a drain
 * at the bound that killed or hung its process — its claim counted it) is
 * abandoned `failed` without a drain; any other is claimed (state `running`,
 * attempts + 1 BEFORE the drain, this process stamped as its owner) and
 * settled. A claim the row refuses — another LIVE process owns it, or it moved
 * on since the listing — is `skipped`: nothing written, nothing drained.
 */
async function replayItem(
	item: ReplayItem,
	entry: LedgerEntry,
	guard: CascadeGuard,
): Promise<ReplayItemOutcome> {
	const now = new Date();
	const spent = item.attempts >= PENDING_TASK_MAX_ATTEMPTS;
	try {
		const claim = await claimPendingTask(
			item.taskId,
			item.attempts,
			now,
			spent ? `abandoned: the process died during drain attempt ${item.attempts}` : undefined,
		);
		if (claim === 'lost') return 'skipped';
	} catch (error) {
		console.error(`[obligation_ledger] claiming pending task ${item.taskId} failed:`, error);
		return 'unsettled';
	}
	if (spent) {
		incrementCounter('observers_obligation_abandoned');
		return 'failed';
	}
	return settleEntry(entry, guard, {
		taskId: item.taskId,
		attempts: item.attempts + 1,
		payload: item.payload,
	});
}

// ---------------------------------------------------------------------------
// THE IN-TRANSACTION BUDGET (RCY-236 — see the header)
// ---------------------------------------------------------------------------

/** Transaction-memo keys of the spill state and the two group actions. */
const LEDGER_SPILL = Symbol('obligation_ledger.spill');
const LEDGER_MARKER = Symbol('obligation_ledger.spill_marker');
const LEDGER_GROUP_DRAIN = Symbol('obligation_ledger.spill_drain');
/** The commit TAIL that hands the transaction's deferred steps over (THE DEFERRED STEPS). */
const LEDGER_DEFERRED_HANDOFF = Symbol('obligation_ledger.deferred_handoff');

/** What a transaction keeps of its spill: a count, its group and its id range — O(1). */
interface SpillState {
	/** Entries queued in memory so far (the budget's count). */
	queued: number;
	group?: string;
	/** The first and the last spilled row (the group's id range). */
	firstId?: number;
	lastId?: number;
	/** Set once the MARKER has marked every spilled row: the group drain runs only then. */
	marked?: boolean;
	/** The gate's injected marker failure (LEDGER_SPILL_MARK_FAULT_KEY). */
	markFault?: boolean;
}

/** The ambient transaction's spill state (created on first use). */
function spillState(): SpillState {
	const memo = getTransactionMemo();
	const known = memo?.get(LEDGER_SPILL) as SpillState | undefined;
	if (known !== undefined) return known;
	const fresh: SpillState = {
		queued: 0,
		markFault: memo?.get(LEDGER_SPILL_MARK_FAULT_KEY) === true,
	};
	memo?.set(LEDGER_SPILL, fresh);
	return fresh;
}

/** The transaction's budget: the gate's override (LEDGER_MEMORY_BUDGET_KEY), else LEDGER_MEMORY_ENTRIES. */
function memoryBudget(): number {
	const override = getTransactionMemo()?.get(LEDGER_MEMORY_BUDGET_KEY);
	return typeof override === 'number' ? override : LEDGER_MEMORY_ENTRIES;
}

/**
 * COUNT a propagating entry against the budget, or SPILL it: true = the entry
 * is recorded in its row only (never queued, never marked in memory). An entry
 * owing nothing is never spilled (it has no row). A spilled entry's RECEIPT is
 * not filled: a receipt is read when its save RETURNS (save_component.ts copies
 * it), which inside a caller's transaction is before any drain — what that
 * caller reads is empty either way; a save's OWN transaction holds one entry.
 */
async function spilledPastBudget(entry: LedgerEntry): Promise<boolean> {
	if (!owesPropagation(entry)) return false;
	const spill = spillState();
	if (spill.queued < memoryBudget()) {
		spill.queued += 1;
		return false;
	}
	await spillEntry(entry, spill);
	return true;
}

/**
 * Record one spilled entry: the group actions registered FIRST (a closed lane
 * refuses before any row is written, as queueOnCommit), the row second, its id
 * widening the group's range.
 */
async function spillEntry(entry: LedgerEntry, spill: SpillState): Promise<void> {
	const guard = await transactionGuard();
	const queued =
		registerCommitActionOnce(LEDGER_MARKER, () => markSpilled(guard, spill)) &&
		registerCommitActionOnce(LEDGER_GROUP_DRAIN, () => drainSpilled(guard, spill)) &&
		registerCommitTail(LEDGER_DEFERRED_HANDOFF, () => handDeferredSteps(guard, entry.actor));
	if (!queued) refuseClosedLane(entry.target);
	spill.group ??= await transactionGroup();
	const { taskId } = await persistEntry(entry, spill.group);
	spill.firstId ??= taskId;
	spill.lastId = taskId;
}

/** The spilled group's id range, or null for a transaction that never spilled. */
function spilledRange(
	spill: SpillState,
): { group: string; firstId: number; lastId: number } | null {
	const { group, firstId, lastId } = spill;
	if (group === undefined || firstId === undefined || lastId === undefined) return null;
	return { group, firstId, lastId };
}

/** Every page of the spilled rows still pending, in id order: `visit` each (fields as asked). */
async function eachSpilledPage(
	spill: SpillState,
	fields: readonly string[],
	visit: (rows: readonly ListedPendingTask[]) => Promise<void>,
): Promise<void> {
	const range = spilledRange(spill);
	if (range === null) return;
	let afterId = range.firstId - 1;
	for (;;) {
		const rows = await store.listGroupTaskPage({
			kind: OBSERVER_OBLIGATION_KIND,
			group: range.group,
			afterId,
			lastId: range.lastId,
			limit: REPLAY_PAGE,
			fields,
		});
		const last = rows.at(-1);
		if (last === undefined) return;
		afterId = last.sectionId;
		await visit(rows);
	}
}

/**
 * THE MARKER (after COMMIT, before the first in-memory drain): every spilled
 * row's slots marked on the transaction guard, as enqueue marks an in-memory
 * entry. A no-op for a transaction that never spilled. A marker that FAILS
 * (a lost connection, a statement timeout) leaves `marked` unset: NO drain of
 * the transaction runs then — neither the group's nor an in-memory one
 * ({@link unshielded}, RCZ-107) — since an unshielded drain could clear a slot
 * the transaction wrote; every row waits, pending, for the next boot's replay,
 * which marks the whole group first. Logged and counted, never thrown.
 */
async function markSpilled(guard: CascadeGuard, spill: SpillState): Promise<void> {
	try {
		// the gate's injected fault (LEDGER_SPILL_MARK_FAULT_KEY) — named as an injection, never
		// dressed as the database failure it stands in for
		if (spill.markFault === true) {
			throw new DedaloError('internal.invariant', {
				message: 'injected spill-marker fault (gate)',
				coordinates: { injected: 'ledger_spill_mark_fault' },
			});
		}
		await eachSpilledPage(spill, REPLAY_LIST_FIELDS, async (rows) => {
			for (const row of rows) {
				const marks = marksOf(row.fields);
				if (marks !== null) markSlots(guard, marks);
			}
		});
		spill.marked = true;
	} catch (error) {
		reportGroupLeft(spill, 'marking', error);
	}
}

/**
 * THE GROUP DRAIN (after COMMIT, in write order after the in-memory entries
 * queued before the first spill): each spilled row drained and settled under
 * the transaction guard exactly as an in-memory entry is (its first attempt,
 * fenced by its stored payload) — no claim: the rows are this LIVE process's,
 * which a peer's replay never lists. A row's drain never throws (settleEntry);
 * a PAGE that cannot be read stops the group, logged and counted, its rows left
 * pending for the next boot's replay (as an unmarked group). Tracked as one
 * unit (awaitObligationDrains).
 */
function drainSpilled(guard: CascadeGuard, spill: SpillState): Promise<void> {
	return tracked(drainMarkedGroup(guard, spill));
}

/** {@link drainSpilled}'s work. */
async function drainMarkedGroup(guard: CascadeGuard, spill: SpillState): Promise<void> {
	// unmarked = the marker failed (and said so): an unshielded drain could clear
	// a slot this transaction wrote, so the group waits for the boot replay
	if (spill.marked !== true) return;
	try {
		await eachSpilledPage(spill, [], async (rows) => {
			const ids = rows.map((row) => row.sectionId);
			for (const item of await readReplayPage(ids, emptyReplayOutcome())) {
				await holdProcessLiveness();
				const durable = { taskId: item.taskId, attempts: 1, payload: item.payload };
				await settleEntry(entryOfPayload(item.payload), guard, durable);
			}
		});
	} catch (error) {
		reportGroupLeft(spill, 'draining', error);
	}
}

/** A group this process could not finish: its pending rows wait for its own sweep ({@link leftGroups}) or a boot. */
function reportGroupLeft(spill: SpillState, step: string, error: unknown): void {
	if (spill.group !== undefined) leftGroups.add(spill.group);
	// its pending rows are replayed by the serving sweep within a minute, or by the next boot
	reportDegraded('obligation_ledger', 'spilled_group.left', error, {
		step,
		group: String(spill.group),
		first_row: String(spill.firstId),
		last_row: String(spill.lastId),
	});
	incrementCounter('observers_obligation_group_left');
}

// ---------------------------------------------------------------------------
// THE DEFERRED STEPS (RC deep audit RCZ-012, owner ruling 2026-12-17)
// ---------------------------------------------------------------------------
//
// One save may expand to more observer targets than a request should serve
// inline (an equivalence class, a term with many referencers). Past the
// operation's bound (config.ops.observerInlineTargetsMax — cascade_deferral.ts
// counts every edge KIND of the whole propagation, its cascade included) an
// edge's targets are NOT served in the request: each becomes a dd1604
// `observer_obligation` row naming one step (`deferred`: its kind, observer,
// depth and chain).
//
// ONE GROUP, ONE JOB PER OPERATION (RDA-129). A transaction's writes share their
// guard, so a step many of them reach is deferred once; the rows of every entry
// join one group (a multi-row INSERT per REPLAY_PAGE — measured: ~13 ms for 200
// targets, ~71 ms for 2000), and ONE maintenance-lane job drains it after the
// transaction's last drain (registerCommitTail). Each entry's rows are written
// before its own row settles, so a death at any point leaves the work pending.
//
// THE DRAIN has no bound and defers nothing again; it runs each step at the
// depth and under the chain it was deferred at, so a cyclic graph is refused as
// it would be inline (RDA-208), and hops a mirror only when it WROTE (RDA-207).
// It shields the slots the operation wrote, and — running later than the save —
// a slot somebody wrote since (CascadeGuard.replay). A process that dies first
// leaves the rows to the next boot's replay, or to a running server's sweep
// (adoptOrphanedObligations — which also takes a cancelled job's rows); a job that
// cannot start drains in the request.
// LIMIT, stated: a deferred mirror recomputes on its own walk (no class memo).

/** The background job kind of a deferred group (media/jobs.ts, lane `maintenance`). */
export const DEFERRED_RECOMPUTE_JOB_KIND = 'observer_deferred_recompute';

/**
 * For the OWNER of a root guard with no ledger entry (a direct
 * propagateToObservers): write what the bound deferred, and hand it over.
 */
export async function settleDeferredSteps(
	guard: CascadeGuard,
	actor: number,
	now: Date,
): Promise<void> {
	await recordDeferredSteps(guard, actor, now);
	await handDeferredSteps(guard, actor);
}

/**
 * WRITE the steps deferred since the last call as rows of the operation's group:
 * one transaction of its own (refused inside an ambient one — the propagation
 * runs after COMMIT). Counted `observers_recompute_deferred` (steps). A write
 * that fails is noted on the drain's sink — the entry's own row then stays, and
 * its replay owes them again — and the steps are forgotten, so a later entry may
 * defer them anew.
 */
async function recordDeferredSteps(guard: CascadeGuard, actor: number, now: Date): Promise<void> {
	const deferral = guard.deferral;
	const steps = deferral?.unwritten.splice(0) ?? [];
	if (deferral === undefined || steps.length === 0) return;
	try {
		refuseDeferInTransaction(steps.length);
		await persistDeferredSteps(deferral, steps, guard, actor, now);
		incrementCounter('observers_recompute_deferred', steps.length);
	} catch (error) {
		// the write that owed the steps keeps its pending task (the failure noted below)
		reportDegraded('obligation_ledger', 'deferred_steps.unrecorded', error, {
			steps: steps.length,
		});
		for (const step of steps) deferral.deferred.delete(cascadeStepKey(step));
		incrementCounter('observers_propagation_failed');
		guard.failures?.push(failureSentence('deferring observer steps', error));
	}
}

/** The deferral opens its own transaction: an ambient one would hold every row until ITS commit. */
function refuseDeferInTransaction(steps: number): void {
	if (!isInTransaction()) return;
	throw new DedaloError('internal.invariant', {
		message: `obligation ledger: deferring ${steps} observer step(s) inside a transaction — the propagation runs after COMMIT`,
	});
}

/**
 * Write one row per step, one transaction — ONE multi-row INSERT per REPLAY_PAGE
 * steps (pending_task_store.ts insertPendingTasks), the Time Machine high water
 * read once: the request pays a statement per page, not per step.
 */
async function persistDeferredSteps(
	deferral: CascadeDeferral,
	steps: readonly CascadeStep[],
	guard: CascadeGuard,
	actor: number,
	now: Date,
): Promise<void> {
	const group = deferral.written?.group ?? `deferred:${crypto.randomUUID()}`;
	const ids = await withTransaction(async () => {
		const inserted: number[] = [];
		// A REPLAY defers under ITS row's high water, never today's (RDA-651): what a
		// curator wrote between the save and this replay is newer than the save, and a
		// fresh mark would let the step's refresh_data clear undo it.
		const tmSince = guard.replay?.sinceTmId ?? (await timeMachineHighWater());
		const tableOf = await matrixTables(steps);
		for (let start = 0; start < steps.length; start += REPLAY_PAGE) {
			const tasks: store.NewPendingTask[] = [];
			for (const step of steps.slice(start, start + REPLAY_PAGE)) {
				const { sectionTipo, sectionId } = step;
				const target = { table: tableOf.get(sectionTipo) ?? 'matrix', sectionTipo, sectionId };
				const entry = deferredEntry(target, step, operationMarks(guard, step), actor, now);
				tasks.push(obligationTask(entry, await entryPayload(entry, group, tmSince)));
			}
			inserted.push(...(await store.insertPendingTasks(tasks)));
		}
		return inserted;
	});
	deferral.written = widenedRows(deferral.written, group, ids);
}

/** The group's id range with `ids` (ascending) added. */
function widenedRows(rows: DeferredRows | undefined, group: string, ids: number[]): DeferredRows {
	const firstId = rows?.firstId ?? Number(ids[0]);
	return { group, firstId, lastId: Number(ids.at(-1)) };
}

/** Each section's matrix table, resolved once per tipo. */
async function matrixTables(steps: readonly CascadeStep[]): Promise<Map<string, string>> {
	const tables = new Map<string, string>();
	for (const { sectionTipo } of steps) {
		if (tables.has(sectionTipo)) continue;
		tables.set(sectionTipo, (await getMatrixTableFromTipo(sectionTipo)) ?? 'matrix');
	}
	return tables;
}

/** What the operation marked on a step's record (CascadeGuard.written / verbatim), for its replay. */
type RecordMarks = Pick<LedgerEntry, 'verbatim' | 'written'>;

/** The guard's marks on one step's record: two lookups, whatever the operation wrote (RDA-630). */
function operationMarks(guard: CascadeGuard, step: CascadeStep): RecordMarks {
	const address = verbatimAddress(step.sectionTipo, step.sectionId);
	return {
		verbatim: guard.verbatim?.has(address) === true,
		written: guard.writtenByRecord?.get(address) ?? [],
	};
}

/** The entry one deferred step's row carries: nothing changed by it, its record's marks kept. */
function deferredEntry(
	target: RecordWriteTarget,
	step: CascadeStep,
	marks: RecordMarks,
	actor: number,
	now: Date,
): LedgerEntry {
	const { kind, observerTipo, depth, chain } = step;
	return {
		target,
		changes: [],
		selfRecompute: [],
		...marks,
		origin: 'recompute',
		deferred: { kind, observerTipo, depth, chain },
		actor,
		now,
		receipt: undefined,
	};
}

/** Drain a deferred step's row (drainEntry's branch): never rethrows. */
async function drainDeferredStep(
	entry: LedgerEntry,
	step: CascadeStep,
	guard: CascadeGuard,
): Promise<void> {
	guard.deferral ??= newCascadeDeferral(true);
	// lazy:cycle the observer engine hands its deferred steps to this ledger
	const { runDeferredStep } = await import('../section/record/observers.ts');
	try {
		await runDeferredStep(step, entry.actor, entry.now, guard);
	} catch (error) {
		const what = `deferred ${step.kind} of '${step.observerTipo}'`;
		// the mirror is stale until its pending task is replayed, or observer_reconcile
		reportDegraded('obligation_ledger', 'deferred_step.failed', error, {
			kind: step.kind,
			observer_tipo: step.observerTipo,
			section_tipo: step.sectionTipo,
			section_id: step.sectionId,
		});

		incrementCounter('observers_propagation_failed');
		guard.failures?.push(failureSentence(what, error));
	}
}

/**
 * Hand the operation's written steps to ONE maintenance-lane background job (its
 * own deadline, stop control and shutdown interrupt; the submitter's identity,
 * never its request stores). A REFUSED submit drains the group here instead —
 * slow, never lost: a live process never replays its own rows, so a group left
 * pending would wait for the next restart. Logged and counted
 * `observers_recompute_deferred_inline`.
 */
async function handDeferredSteps(origin: CascadeGuard, actor: number): Promise<void> {
	const rows = origin.deferral?.written;
	if (origin.deferral === undefined || rows === undefined) return;
	origin.deferral.written = undefined;
	const guard = rootGuard(`ledger:${rows.group}`);
	guard.deferral = newCascadeDeferral(true);
	guard.verbatim = origin.verbatim;
	guard.written = origin.written;
	const spill: SpillState = { queued: 0, ...rows };
	let started = false;
	const drain = async ({ signal }: { signal: AbortSignal }) => {
		started = true;
		await drainDeferredGroup(guard, spill, signal);
		return { group: rows.group, first_id: rows.firstId, last_id: rows.lastId };
	};
	// stopped while still queued: no worker runs to say the group was left
	const onTerminal = () => {
		if (!started) leftGroups.add(rows.group);
	};
	try {
		// lazy:cold only a save past the inline bound needs a background job
		const { mediaJobs } = await import('../media/jobs.ts');
		mediaJobs.submit(DEFERRED_RECOMPUTE_JOB_KIND, drain, {
			lane: 'maintenance',
			userId: actor,
			onTerminal,
		});
	} catch (error) {
		// drained in the request instead: slow, never lost
		reportDegraded('obligation_ledger', 'deferred_group.no_job', error, { group: rows.group });

		incrementCounter('observers_recompute_deferred_inline');
		await drainDeferredGroup(guard, spill, undefined);
	}
}

/**
 * The job's drain: the spilled-group drain, stopping between rows when the job
 * is stopped — the job manager's own abort reason rethrown (jobAbortReason:
 * stop / deadline / shutdown), reported by reportGroupLeft; no signal (the
 * in-request drain) never stops. Each row under the writer's identity, and
 * TM-guarded like a replay: the save has answered, so a refresh_data slot may
 * have been written by hand since.
 */
function drainDeferredGroup(
	guard: CascadeGuard,
	spill: SpillState,
	signal: AbortSignal | undefined,
): Promise<void> {
	return tracked(
		(async () => {
			try {
				await eachSpilledPage(spill, [], async (rows) => {
					const ids = rows.map((row) => row.sectionId);
					for (const item of await readReplayPage(ids, emptyReplayOutcome())) {
						signal?.throwIfAborted();
						// a peer's sweep reads a lost lease as a dead process (RDA-631)
						await holdProcessLiveness();
						const durable = { taskId: item.taskId, attempts: 1, payload: item.payload };
						await inWriterScope(item.payload, () =>
							settleEntry(
								entryOfPayload(item.payload),
								replayGuardFor(guard, item.payload),
								durable,
							),
						);
					}
				});
			} catch (error) {
				reportGroupLeft(spill, 'draining the deferred', error);
			}
		})(),
	);
}

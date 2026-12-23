/**
 * Server-side observers (PHP component_common::propagate_to_observers →
 * update_observer_data): when an OBSERVED component saves, its declared
 * observers recompute.
 *
 * HOME (moved from api/handlers 2026-07-24): this is WRITE-CASCADE domain
 * logic. Since CLOSURE_PLAN Step 2 (the obligation ledger) it is fired by the
 * RECORD-WRITE CHOKEPOINT itself, never by a door: every writer in
 * section_record/record_write.ts declares what it changed to afterRecordWrite,
 * and section_record/obligation_ledger.ts drains the propagation post-commit.
 * So EVERY write propagates — the save, the time machine's restores and
 * undeletes, the bulk revert, the delete doors, a duplicate, a create with
 * relation defaults. The doors that used to call propagateToObservers
 * themselves (and the ones that forgot to — CORE-1) are gone; the exclusivity
 * is gated (write_obligations_tripwire leg B4: the ledger's drain and the
 * cascade hop are the ONLY callers). A writer that does NOT reach the
 * chokepoint is in that census with its reason and is healed by
 * scripts/observer_reconcile.ts (standing case: the v6→v7 update lane,
 * portalize included).
 *
 * EVERY write states BOTH halves of what changed — the saved value AND the
 * locators the change REMOVED (ObservedChange, 2026-08-06), computed by the
 * ledger from the before-image the chokepoint read under the row lock.
 * Propagation used to see the post-save value alone, so a dropped locator's
 * mirror was never revisited and kept a dead reference forever.
 *
 * Coverage (measured on this ontology):
 *   - 58/66 observer configs are CLIENT-only (no `server` key) → nothing to
 *     do on the server;
 *   - the dominant server config is {config:{use_observable_dato}, perform:
 *     set_dato_external} — the hierarchy93 ← rsc387 family: the observer
 *     component AT EACH TARGET of the saved data recomputes its EXTERNAL
 *     value = every record referencing the target through
 *     properties.source.component_to_search, order-preserved (existing
 *     entries kept in place, new ones appended with the next item id —
 *     PHP-oracle-verified byte shape);
 *   - component_info observers (incl. the component_state/calculation
 *     aliases) — 2026-07-10, oracle-verified on scratch twins: BOTH server
 *     shapes recompute the widgets. `filter:{SQO}` (numisdata595/oh87 — the
 *     observed component lives on ANOTHER section) fills every clause's q
 *     with the saved record's locator (+ from_component_tipo from the
 *     clause's last path step) and searches the observer's section for the
 *     referencing records; `filter:false` (rsc19/test180/numisdata1125 —
 *     same-record observers) targets the saved record itself. Per target
 *     PHP writes ONE matrix_time_machine row (lg-nolan, the computed live
 *     shape) and — measured, deliberate — does NOT touch the live misc
 *     column (stored misc values are LEGACY; live reads fall back to live
 *     compute). Targets equal to the saved record additionally ride the
 *     save response's data array (mode 'list', the client refresh);
 *   - other `server.filter` + perform shapes remain LEDGERED (logged skip,
 *     never guessed).
 *
 * DISCOVERY (Act 2, 2026-08-02): edges come from the ontology-wide
 * SUBSCRIPTION REGISTRY (./observer_subscriptions.ts) — no longer from the
 * saved node's `properties.observers` alone. THE DISPATCH RULE (owner ruling
 * 2026-08-02): an edge dispatches iff the OBSERVER declares it in
 * `properties.observe` with a `server` block (plus wildcard edges compiled
 * from forward specs) — the ontology decides; no code table gates it. A
 * reverse-only declaration (observe half alone) dispatches like any other —
 * the single-declaration model that closes the rsc19 -> oh28 defect. The
 * SQO-filter recompute's host section comes from the registry's 4-step
 * resolution (observe-entry scope → forward spec → observer's own section
 * with virtual↔real equivalence → loud refusal); dead config (forward-only
 * specs, dead wildcards, unresolved hosts) is a LOUD contract violation
 * (gate-RED where the suite ontology carries it; boot-probe/gauge/counter on
 * a production ontology — see observer_subscriptions.ts header).
 * Classification, the resolvers and every perform below are untouched.
 *
 * VALUE LAWS (2026-10-30, ./external_laws/): a set_dato_external edge's
 * targets come from the closed resolver table (resolvers.ts — PHP's config
 * switch: self_and_observable / observable / inverse / self), and what the
 * recompute stores comes from the observer's ONE classified law (classify.ts:
 * law (c) inverse_search, source_overwrite, observed_data — or a refusal). The
 * Phase-0 disarm that refused both PHP sub-laws is gone; the kernel below
 * (recomputeExternalRelation) runs every law through one merge and one tail,
 * and a mirror is only BORN on a record whose section declares the observer.
 * refreshExternalMirror is the on-demand door (the portal's update-external
 * button, through section/record/external_refresh.ts).
 *
 * THE DEFAULT BRANCH, GENERALIZED (portal order model, 2026-10-31 — dated
 * addendum on WC-2026-08-02-observer-relay-writes-nothing): no `perform`,
 * `filter` absent, a config naming `use_observable_dato` OR
 * `use_inverse_relations`. Per target it RE-SAVES the observer through its OWN
 * save rules (resaveObserverThroughSaveRules → record_write.ts
 * applyKeySaveRules; written through the cascade-owned door
 * persistObserverResaveKeys ONLY when the rules change the stored value —
 * today a declared-order portal re-sorted, TM-audited), then relays the hop as
 * before. Identity rules write nothing, so every shipped relay edge is
 * unchanged. The inverse targets are the records referencing the saved one
 * through the edge's `via` (external_laws/resolvers.ts inverseHostTargets) —
 * the order-derived edges observer_subscriptions.ts pass 4 builds from each
 * portal's `order` declaration, so editing a linked record's ordering column
 * re-sorts every host with no host save. Dedup on the guard's own `resaved`
 * namespace, never `recomputed`.
 *
 * THE `refresh_data` PERFORM (2026-11-13, owner ruling A4 — T1-U05 option A,
 * WC-2026-11-13-observer-refresh-data; the one shipped edge rsc1214 ←
 * rsc1156): the closed action grammar `on_empty → empty_data` (./refresh_data.ts)
 * CLEARS the observer slot on each HOST target whenever the observed value
 * CHANGED — PHP's effective behaviour (its `on_empty` test was always true),
 * named honestly. Targets come from the same resolver table with no law (not a
 * mirror); the write goes through the cascade-owned re-save door
 * (persistObserverResaveKeys, the audited tail) and hops as 'refresh' with the
 * cleared locators as the removed set; a slot already empty writes nothing; a
 * non-host target (PHP wrote an empty slot onto the observable's FOREIGN
 * section) is the counted no-op. The former named exemption is gone.
 */

import { config } from '../../../config/config.ts';
import { incrementCounter } from '../../api/counter_store.ts';
import { computeInfoWidgets } from '../../components/component_info/widgets/registry.ts';
import { normalizeWidgetEntryKeys } from '../../components/component_info/widgets/widget_common.ts';
import { MATRIX_JSONB_COLUMNS, type MatrixJsonbColumn } from '../../db/matrix.ts';
import { readMatrixKeyForUpdate } from '../../db/matrix_write.ts';
import { isInTransaction, registerCommitAction, sql, withTransaction } from '../../db/postgres.ts';
import { recordTimeMachine, slotHasTimeMachineRowSince } from '../../db/time_machine.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import { reportDegraded } from '../../errors/swallow.ts';
import {
	getColumnNameByModel,
	getMatrixTableFromTipo,
	getModelByTipo,
	getNode,
} from '../../ontology/resolver.ts';
import { mayDeclareOrder } from '../../relations/order_locators.ts';
// type-only: erased at build (no relations↔section value cycle).
import type { RelatedClassMemo } from '../../relations/related.ts';
import { runWithRequestLangs } from '../../resolve/request_lang.ts';
// static: section_record/index.ts reaches this module through no static import (lazy_scc leg C)
import {
	applyKeySaveRules,
	hiIndexDisagrees,
	persistObserverMirrorKeys,
	persistObserverResaveKeys,
	persistRefreshedMirrorKeys,
	removedLocators,
} from '../../section_record/index.ts';
import { holdLiveRecord } from '../../section_record/locator_targets.ts';
import { settleDeferredSteps } from '../../section_record/obligation_ledger.ts';
import { failureSentence } from '../../section_record/pending_task_store.ts';
import { currentRequestId, runWithRequestContext } from '../../security/request_context.ts';
import {
	admitInline,
	type CascadeDeferral,
	type CascadeStep,
	type CascadeStepKind,
	cascadeStepKey,
	newCascadeDeferral,
} from './cascade_deferral.ts';
import { dbTimestamp } from './create_record.ts';
// external_laws/: inverse_search.ts and merge.ts are already re-exported below
// (no static cycle back); the remaining law modules (classify / resolvers) are
// reached by dynamic import below, except types.ts (import-free leaf).
import { equivalenceClassesMoved, type ObservableTarget } from './external_laws/inverse_search.ts';
import { mergeMirror } from './external_laws/merge.ts';
import {
	EXTERNAL_REFERENCES_FREEZE,
	type ExternalLawRefusalReason,
	type StoredLocator,
} from './external_laws/types.ts';
import { MAX_CASCADE_DEPTH } from './observer_limits.ts';
import {
	entryServerBlock,
	getObserverSubscriptions,
	isSqoFilter,
	type ObserveEntry,
	type ObserverSubscription,
} from './observer_subscriptions.ts';
// The refresh_data PURE half (a leaf: concepts/ only) — STATIC since the origin
// refusal (A4 Q3, 2026-11-14) reads its set on every dispatch; the dispatch
// below reaches the grammar and the trigger through the same static edge (no
// cycle: refresh_data.ts imports nothing of section/record/).
import {
	isObservedChangeOrigin,
	OBSERVED_CHANGE_ORIGINS,
	type ObservedChangeOrigin,
	parseRefreshDataParams,
	refreshDataTrigger,
} from './refresh_data.ts';

/**
 * MOVED to external_laws/ (2026-10-30) — law (c)'s seed and the mirror item-id
 * rule live behind the ExternalValueLaw interface now; re-exported here so the
 * gates and scripts that pinned them by this path keep one name for them.
 */
export {
	buildExternalSeed,
	collectExternalSeed,
	type ExternalSeedIO,
	type ExternalSeedLocator,
} from './external_laws/inverse_search.ts';
export { nextObserverItemId } from './external_laws/merge.ts';

/**
 * D2 — THE BOUNDED CASCADE GUARD. PHP's propagation is transitively recursive
 * (every recompute/relay ends in Save() → propagate_to_observers) and
 * UNGUARDED — no visited set, no depth budget: a cyclic observe graph
 * infinite-loops the PHP engine. TS re-enters propagation ONLY through
 * emitCascadeHop/runObserverCascadeHop below, carrying this guard as a
 * PARAMETER (never module state — module_state_tripwire): a shared visited
 * set keyed `observerTipo|performKind|section_tipo|section_id` and a depth
 * budget (MAX_CASCADE_DEPTH). Exceeding either is a LOUD, counted stop
 * naming the full chain — never a silent truncation, never a hang. The
 * measured real graph is depth ≤ 2 with zero cycles, so the budget is a
 * backstop, not a workload.
 *
 * The cascade is UNCONDITIONAL (2026-08-02): the ontology's observers/observe
 * declarations are the source of truth, and the mirrors are STORED relation
 * data — gating declared edges behind a config key made two installs with the
 * same ontology store different values. The DEDALO_OBSERVER_CASCADE rollout
 * flag was retired the day the benchmark cleared it (typical external hop p50
 * 1.3ms / p90 3.1ms; worst real case 22ms; depth ≤ 2, zero cycles —
 * WC-2026-08-02-observer-cascade-bounded-flag).
 */
export interface CascadeGuard {
	/** Hops taken to REACH the current propagation (root = 0). */
	depth: number;
	/** MAX_CASCADE_DEPTH at the root; tests may plant a smaller budget. */
	maxDepth: number;
	/** SHARED across the whole cascade tree — one re-entry per node, ever. */
	visited: Set<string>;
	/**
	 * Recomputes already performed in this logical operation, keyed
	 * `observerTipo|section_tipo|section_id`. SHARED like `visited`, and for
	 * the same reason: a recompute is idempotent, so doing it twice is pure
	 * waste — and a door that propagates in a LOOP (delete_record step 9 fires
	 * once per rewritten owner) would otherwise redo the same class over and
	 * over. Measured: deleting numisdata3/17463 rewrites 1,189 owners, and
	 * without sharing this set every type shared by those coins had its whole
	 * equivalence class recomputed up to 1,189 times, synchronously, inside
	 * the HTTP request. Execute-once matches the visited set's own semantics
	 * (a ledgered divergence from PHP's re-execute-to-fixpoint —
	 * WC-2026-08-02-observer-cascade-bounded-flag).
	 */
	recomputed: Set<string>;
	/**
	 * Re-saves already performed in this logical operation (the DEFAULT
	 * branch's resaveObserverThroughSaveRules — portal order model), keyed
	 * `resave|observerTipo|section_tipo|section_id`. Its OWN namespace, never
	 * `recomputed`: a re-save and an external-mirror recompute of the SAME
	 * observer slot are different work (a declared-order portal that is also a
	 * set_dato_external mirror needs both), and sharing the identical
	 * `observerTipo|section_tipo|section_id` key would let whichever ran first
	 * silently skip the other — a stale mirror or an unsorted array. SHARED like
	 * `visited`. Optional: a guard built without it (the obligation ledger's
	 * per-transaction root, hand-built test guards) gets one on first use
	 * (resavedSetOf), planted on that guard object, so every hop below it shares
	 * it.
	 */
	resaved?: Set<string>;
	/**
	 * Records born VERBATIM in this logical operation (`section_tipo|section_id`,
	 * obligation_ledger.ts verbatimAddress): a bulk revert's undelete keeps the
	 * snapshot's own modified stamps, so a recompute of a covered slot ON such a
	 * record writes the mirror WITHOUT stamping it — a derived write must not
	 * turn a verbatim undelete into a stamped one (a revert of the revert
	 * compares those stamps). SHARED like `visited`; absent = none.
	 */
	verbatim?: Set<string>;
	/**
	 * Observer SLOTS this logical operation WROTE itself
	 * (`tipo|section_tipo|section_id`, obligation_ledger.ts writtenSlotKey —
	 * every key a declared write touched, filled AT ENQUEUE like `verbatim`): the
	 * `refresh_data` clear (applyRefreshDataClear) never clears one — a CSV
	 * import row saving the person and the milestone in one transaction drains
	 * the person's entry after BOTH landed, and the clear would undo the row's
	 * own milestone. SHARED like `visited`; absent = none.
	 */
	written?: Set<string>;
	/**
	 * The tipos of `written` by record address (obligation_ledger.ts markSlots fills
	 * both): what a deferred step's row carries of its record, looked up — never
	 * regrouped from the whole operation's slots per entry (RDA-630).
	 */
	writtenByRecord?: Map<string, string[]>;
	/**
	 * GENERATIONS of this logical operation's DERIVED writes (owner ruling
	 * 2026-11-27 — the addenda on WC-2026-09-30-record-write-obligation-ledger and
	 * WC-2026-08-02-observer-cascade-bounded-flag): execute-once becomes
	 * generation-aware. Every recompute that WROTE a mirror takes the next `seq`
	 * and hops with it; a slot's recompute is deduplicated only when it ran at or
	 * after the generation of the input that reaches it (`recomputedAt` ≥ the
	 * hop's `inputSeq`) — else it is REDONE (counted
	 * `observers_cascade_regenerated`): a mirror of a mirror recomputed while its
	 * input still held a phantom (a save queued before a soft-cascade or
	 * undelete restore, one transaction) converges in the same operation. A hop
	 * already emitted is re-emitted only for a NEWER generation (`emittedAt`).
	 * Only DERIVED writes count — a primary write never bumps `seq`, so an
	 * ordinary save (and the 1,189-owner delete loop) stays execute-once. SHARED
	 * like `visited`; optional, planted on first use (generationsOf) like
	 * `resaved`.
	 */
	generations?: CascadeGenerations;
	/**
	 * THE INLINE BOUND of this logical operation (RCZ-012, owner ruling 2026-12-17
	 * — cascade_deferral.ts): how many observer steps of EVERY kind (mirror
	 * recompute, info computation, relay, refresh_data clear) it ran inline, and
	 * the ones it left to the background past
	 * `config.ops.observerInlineTargetsMax`. SHARED like `visited` — a hop never
	 * starts a new allowance (RDA-130). Optional, planted on first use
	 * (deferralOf) like `resaved`.
	 */
	deferral?: CascadeDeferral;
	/**
	 * The generation of the derived write whose hop REACHED this propagation (0 /
	 * absent = a primary write's: the root, or a hop of a write that bumped
	 * nothing). PER HOP, never shared — set on the child guard by emitCascadeHop.
	 */
	inputSeq?: number;
	/** Per-branch human-readable path (`tipo@section/id`) for loud failures. */
	chain: string[];
	/**
	 * The DRAIN's failure sink (RCD-24 — obligation_ledger.ts durable store):
	 * every swallowed propagation / hop / re-save failure below this guard
	 * pushes its message here (noteGuardFailure), so the drain of a durable
	 * obligation knows whether it SETTLED — a failed one keeps its dd1604 row
	 * (attempts + 1, last error) instead of being deleted as done. A deliberate
	 * refusal (cycle, depth budget, shrink) is an answer, not a failure: a retry
	 * gives the same one, so it is never pushed. SHARED by reference like
	 * `visited`; absent = nobody listens (the swallow stays loud and counted).
	 */
	failures?: string[];
	/**
	 * A BOOT REPLAY of a durable obligation (obligation_ledger.ts
	 * replayPendingObligations, RCD-24): the change it carries is a STORED
	 * payload, possibly old. The recomputes read truth and are idempotent; the
	 * one edge-triggered effect — the `refresh_data` clear — is re-run only on
	 * a slot nobody wrote since the original save (applyRefreshDataClear).
	 * `sinceTmId` is the Time Machine high-water id read when the ORIGINAL write
	 * recorded its obligation (ObligationPayload.tmSince, RCZ-078 — ids, never
	 * the second-truncated wall clock) — the probe's only input; every write a
	 * replay makes is stamped at the drain (`now`), never at the stored instant,
	 * or a target's modified date and its TM history would go backwards (RCX-104,
	 * WC-2026-11-30-replay-stamps-drain-time).
	 * SHARED by reference with every child guard, like `failures`.
	 */
	replay?: { readonly sinceTmId: number };
}

/** Push a swallowed failure onto the guard's drain sink (CascadeGuard.failures). */
function noteGuardFailure(guard: CascadeGuard | undefined, what: string, error: unknown): void {
	guard?.failures?.push(failureSentence(what, error));
}

/**
 * MARK ON SUCCESS (P2-12). Every execute-once set of a guard (`recomputed`,
 * `resaved`, `visited`) means "THIS operation already did it" — and a later
 * reach of the same key is deduped on that word. So the key is claimed for the
 * duration of `work` (a re-entrant reach while it runs dedups, as before) and
 * RELEASED when `work` throws: a failed attempt did not do it. Without the
 * release the next reach in the same operation — a converged branch, or the
 * next obligation drained on the transaction's shared guard — was deduped as
 * though done, wrote nothing, and its drain settled clean over a stale mirror.
 * The failure propagates untouched (a `finally`, no catch) to the caller's
 * containment, which logs, counts and records it on the drain's sink
 * (noteGuardFailure).
 */
async function claimUntilSettled<T>(
	claimed: Set<string>,
	key: string,
	work: () => Promise<T>,
): Promise<T> {
	claimed.add(key);
	let settled = false;
	try {
		const outcome = await work();
		settled = true;
		return outcome;
	} finally {
		// the failure itself propagates untouched — only the claim is undone
		if (!settled) claimed.delete(key);
	}
}

/** The shared generation clock of one logical operation (CascadeGuard.generations). */
export interface CascadeGenerations {
	/** The last generation issued (0 = no derived write yet). */
	seq: number;
	/** `observerTipo|section_tipo|section_id` → the generation its last recompute read. */
	recomputedAt: Map<string, number>;
	/** emitCascadeHop's visited key → the generation of the hop it last emitted. */
	emittedAt: Map<string, number>;
	/**
	 * emitCascadeHop's visited key → the generations of its hops still PENDING or
	 * DISPATCHED (a failed one leaves): the key stays visited, at the newest of
	 * them, while any remains (P2-12) — planted on first claim.
	 */
	liveEmissions?: Map<string, Set<number>>;
}

/** The guard's generation clock — planted on first use (CascadeGuard.generations). */
function generationsOf(guard: CascadeGuard): CascadeGenerations {
	guard.generations ??= { seq: 0, recomputedAt: new Map(), emittedAt: new Map() };
	return guard.generations;
}

/**
 * Mark a hop visited (and its emission generation) for the cascade — and hand
 * back the RELEASE: MARK ON SUCCESS (P2-12, claimUntilSettled's rule), a hop that
 * failed did not dispatch, so a converged branch reaching this node later must
 * retry it instead of skipping it as converged. One key can hold several claims
 * (a newer generation re-emits it before the older hop ran — both deferred to the
 * commit lane): the release withdraws only ITS generation, and the key stays
 * visited, at the newest generation still pending or dispatched, while any is.
 */
function claimHopVisit(
	guard: CascadeGuard,
	generations: CascadeGenerations,
	key: string,
	hopGeneration: number,
): () => void {
	generations.liveEmissions ??= new Map();
	const live = generations.liveEmissions.get(key) ?? new Set<number>();
	generations.liveEmissions.set(key, live.add(hopGeneration));
	guard.visited.add(key);
	generations.emittedAt.set(key, hopGeneration);
	return () => {
		live.delete(hopGeneration);
		if (live.size > 0) {
			generations.emittedAt.set(key, Math.max(...live));
			return;
		}
		generations.liveEmissions?.delete(key);
		guard.visited.delete(key);
		generations.emittedAt.delete(key);
	};
}

/** The guard a hop's own dispatch runs under: the parent's shared sets, one level deeper. */
function childGuardOf(
	guard: CascadeGuard,
	generations: CascadeGenerations,
	hopGeneration: number,
	depth: number,
	chainLabel: string,
): CascadeGuard {
	return {
		maxDepth: guard.maxDepth,
		visited: guard.visited,
		recomputed: guard.recomputed,
		// planted on the parent first, so siblings and descendants share ONE set
		resaved: resavedSetOf(guard),
		verbatim: guard.verbatim,
		written: guard.written,
		deferral: deferralOf(guard),
		generations,
		inputSeq: hopGeneration,
		depth,
		chain: [...guard.chain, chainLabel],
		failures: guard.failures,
		...(guard.replay !== undefined ? { replay: guard.replay } : {}),
	};
}

/**
 * Emit one cascade hop: guard-check (visited + depth budget), then either run
 * it immediately (no ambient transaction) or defer it to the COMMIT-ONLY lane
 * (B6/W12: inside an ambient tx — import_csv wraps whole rows — the hop must
 * fire only after the outer COMMIT, reading committed state; on ROLLBACK it is
 * discarded with the state it would have propagated). Pre-gated on the
 * observer itself declaring `observers` (a hop into a leaf is a no-op by
 * construction — skipping it keeps the commit lane and the guard log honest).
 *
 * Exported ONLY for the leaked-continuation drop gate in
 * observer_cascade_native.test.ts — production re-entry goes through
 * propagateToObservers.
 */
export async function emitCascadeHop(
	guard: CascadeGuard,
	observerTipo: string,
	kind: 'relay' | 'external' | 'info' | 'refresh',
	sectionTipo: string,
	sectionId: number,
	userId: number,
	now: Date,
	/**
	 * The locators the written observer DROPPED (an external recompute's
	 * `droppedLocators`): the hop propagates their removal, so an observer of
	 * this observer re-derives the records that left it. Absent = none.
	 */
	removed: readonly unknown[] = [],
	/**
	 * The generation of the DERIVED write this hop announces (CascadeGuard
	 * .generations); absent = the reaching propagation's own (`inputSeq`), so a
	 * relay or info hop carries its input's generation forward.
	 */
	generation?: number,
): Promise<void> {
	// Leaf pre-gate (Act 2: registry, not the node's own `observers` array):
	// a hop is worth scheduling only when the observer's OWN saves would
	// dispatch something — any subscription registered for it (forward-
	// declared, or a reverse-only observe+server declaration: those dispatch
	// by the ontology rule). A node with no subscriptions at all is a leaf —
	// no commit-lane task / guard entry / read appears for it.
	const hopSubscriptions = await getObserverSubscriptions(observerTipo);
	if (hopSubscriptions.length === 0) return; // leaf — nothing to relay into
	const chainLabel = `${observerTipo}@${sectionTipo}/${sectionId}`;
	const key = `${observerTipo}|${kind}|${sectionTipo}|${sectionId}`;
	const generations = generationsOf(guard);
	const hopGeneration = generation ?? guard.inputSeq ?? 0;
	if (guard.visited.has(key) && !isNewerHop(guard, generations, key, chainLabel, hopGeneration)) {
		// A revisit stops the branch either way (execute-once dispatch — the
		// visited set is shared across the whole cascade tree), but the TWO cases
		// are different signals (review 2026-08-02): the node already on the
		// CURRENT branch's chain is a TRUE CYCLE (PHP would infinite-loop —
		// incident signal, counter must stay 0); a node reached through a
		// DIFFERENT branch is a CONVERGED DIAMOND — legitimate graph shape,
		// deduped by design (execute-once vs PHP's re-execute-to-fixpoint is a
		// ledgered divergence: WC-2026-08-02-observer-cascade-bounded-flag).
		if (guard.chain.includes(chainLabel)) {
			console.error(
				`observer cascade CYCLE refused (node '${key}' is on its own chain) — chain: ${[...guard.chain, chainLabel].join(' -> ')}`,
			);
			incrementCounter('observers_cascade_cycle_refused');
		} else {
			console.warn(
				`observer cascade converged path skipped (node '${key}' already dispatched via another branch — benign dedup) — chain: ${[...guard.chain, chainLabel].join(' -> ')}`,
			);
			incrementCounter('observers_cascade_converged_skipped');
		}
		return;
	}
	const nextDepth = guard.depth + 1;
	if (nextDepth > guard.maxDepth) {
		console.error(
			`observer cascade DEPTH BUDGET exceeded (hop ${nextDepth} > max ${guard.maxDepth}) — chain: ${[...guard.chain, chainLabel].join(' -> ')} — cascade STOPPED here (counted: observers_cascade_depth_exceeded)`,
		);
		incrementCounter('observers_cascade_depth_exceeded');
		return;
	}
	const release = claimHopVisit(guard, generations, key, hopGeneration);
	const childGuard = childGuardOf(guard, generations, hopGeneration, nextDepth, chainLabel);
	const hop = async (): Promise<void> => {
		const ran = await runObserverCascadeHop(
			observerTipo,
			sectionTipo,
			sectionId,
			userId,
			now,
			childGuard,
			removed,
		);
		if (ran !== true) release(); // MARK ON SUCCESS (P2-12): a failed hop is not "visited"
	};
	if (isInTransaction()) {
		if (!registerCommitAction(hop)) {
			// The commit lane refused the registration: the ambient tx context is
			// present but its queue already drained — an S2-14 LEAKED CONTINUATION
			// (unawaited promise from inside a settled withTransaction). Running
			// the hop inline here would trip the B6 assert (isInTransaction() is
			// deliberately still true on an expired handle), so the hop is DROPPED
			// — but never silently: loud + counted (review 2026-08-02; this was
			// the dispatch's one silent-truncation path).
			console.error(
				`observer cascade hop DROPPED (commit lane closed — leaked continuation past withTransaction?) — chain: ${childGuard.chain.join(' -> ')} (counted: observers_cascade_hop_dropped)`,
			);
			incrementCounter('observers_cascade_hop_dropped');
		}
	} else {
		await hop();
	}
}

/**
 * A revisited hop key is RE-EMITTED only for a NEWER derived generation than the
 * one it last emitted (CascadeGuard.generations) — and never when the node is on
 * its own chain (a TRUE cycle stays refused, whatever the generation).
 */
function isNewerHop(
	guard: CascadeGuard,
	generations: CascadeGenerations,
	key: string,
	chainLabel: string,
	hopGeneration: number,
): boolean {
	if (guard.chain.includes(chainLabel)) return false;
	return hopGeneration > (generations.emittedAt.get(key) ?? 0);
}

/**
 * One cascade hop: read the observer's CURRENT value "with references" (PHP
 * sets observable_dato = get_dato_with_references() for
 * component_relation_related, get_dato() otherwise, before the re-save —
 * getStoredWithReferences dispatches on the model and degrades to the stored
 * bag for every other model) and re-enter propagation as if the observer had
 * just saved. WRITES NOTHING itself (WC-2026-08-02-observer-relay-writes-nothing).
 *
 * MUST NOT run inside an ambient transaction (B6): withTransaction JOINS an
 * ambient tx, so the hop's recompute writes would ride a transaction it does
 * not own — and escaping onto a second connection would deadlock on the
 * outer tx's row locks undetectably. The assert throws WITH the chain (the
 * caller coordinates); scheduling through emitCascadeHop can never trip it
 * (in-tx emission defers to the commit lane). Per-hop errors below the assert
 * are swallowed LOUDLY — permitted precisely because the hop owns every
 * transaction it opens (an ambient tx would be poisoned by a swallowed error;
 * that is what the assert forbids).
 *
 * Answers `true` when the hop DISPATCHED; a failed hop (logged, counted, noted
 * on the guard) answers nothing, so its emitter releases the node (P2-12).
 */
export async function runObserverCascadeHop(
	observerTipo: string,
	sectionTipo: string,
	sectionId: number,
	userId: number,
	now: Date,
	guard: CascadeGuard,
	removed: readonly unknown[] = [],
): Promise<true | undefined> {
	if (isInTransaction()) {
		incrementCounter('observers_cascade_in_transaction_refused');
		throw new DedaloError('internal.invariant', {
			message: `runObserverCascadeHop: refusing to run inside an ambient transaction — hop '${observerTipo}' @ ${sectionTipo}/${sectionId}, chain: ${guard.chain.join(' -> ')}. Cascade hops read committed state and open their own transactions (B6); schedule through registerCommitAction / emitCascadeHop instead.`,
			coordinates: { tipo: observerTipo, section_tipo: sectionTipo, section_id: sectionId },
		});
	}
	try {
		const node = await getNode(observerTipo);
		// alias lookup registration (see collectExternalSeed for why this load
		// is dynamic and unconditional).
		await import('../../components/registry.ts');
		const model = node === null ? null : await getModelByTipo(observerTipo);
		const { getStoredWithReferences } = await import('../../relations/related.ts');
		const payload = await getStoredWithReferences(
			observerTipo,
			sectionTipo,
			sectionId,
			node?.properties ?? null,
			model,
			'lg-nolan',
		);
		await propagateToObservers(
			observerTipo,
			sectionTipo,
			sectionId,
			// A hop is a CURRENT-STATE event: it re-reads the observer's value and
			// re-enters propagation. Its removal knowledge is what the WRITE that
			// scheduled it dropped (an external recompute's droppedLocators): without
			// it, an observer of this observer never re-derives a record that left —
			// that record is in no current value, so no saved target reaches it.
			{ saved: payload, removed: [...removed], origin: 'hop' },
			userId,
			now,
			guard,
		);
		return true;
	} catch (error) {
		reportDegraded('observers', 'cascade_hop.failed', error);
		// Hop-owned containment (B6): safe to swallow ONLY because the assert
		// above guarantees no ambient transaction can be poisoned. Loud + counted.
		console.error(
			`observer cascade hop failed (swallowed) — '${observerTipo}' @ ${sectionTipo}/${sectionId}, chain: ${guard.chain.join(' -> ')}:`,
			error,
		);
		incrementCounter('observers_cascade_hop_failed');
		noteGuardFailure(guard, `cascade hop '${observerTipo}' @ ${sectionTipo}/${sectionId}`, error);
	}
}

/**
 * Fires the server-side observers of a just-written component. REFUSES to run
 * inside a transaction (B6): the recomputes read COMMITTED state and open their
 * own transactions, and the ledger (section_record/obligation_ledger.ts)
 * drains every write's propagation post-commit — so an in-transaction call is
 * a programming error, thrown before anything runs. Below that assert it never
 * throws: a failure is swallowed loudly and counted
 * (`observers_propagation_failed`), because a committed write must never be
 * undone by a DERIVED recompute — observer_reconcile repairs the mirror.
 * Returns the recomputed observer DATA ITEMS whose target IS the saved
 * record (PHP observers_data — merged into the save response so the
 * actively-edited record's info widget refreshes client-side).
 *
 * `cascade` is the bounded-dispatch guard (D2) threaded through relay /
 * recompute re-entries; the ledger passes ONE per transaction, so every write
 * of one logical operation shares its visited/recomputed sets. Absent, the
 * root guard is created here (the cascade always fires for a declared edge;
 * see the CascadeGuard header).
 */

/**
 * WHAT CHANGED at the saved component — both halves, because both name
 * records whose observers must recompute (2026-08-06).
 *
 * `removed` is REQUIRED, deliberately: propagation used to receive the
 * post-save value alone, so a locator the save DROPPED was never visited and
 * its mirror silently kept a dead reference (the reported numisdata36
 * equivalence case — removing the link recomputed neither side). A trailing
 * optional parameter would have defaulted to exactly that bug, which is the
 * same shape as the omitted-argument hole that armed the 2026-08-02 wipe.
 * Every call site must state its removed set, even when it is `[]`.
 */
export interface ObservedChange {
	/** The component's value AFTER the save (PHP's observable data). */
	saved: unknown[];
	/** Locators present BEFORE the save and absent after it. */
	removed: unknown[];
	/**
	 * The value BEFORE the save, when the door knows it — the ledger always
	 * does (the before-image the chokepoint read under the row lock). A cascade
	 * hop carries none: there the observed is an observer that just WROTE, and
	 * the hop itself is the change. Read by ONE consumer, the `refresh_data`
	 * perform's trigger (refresh_data.ts observedValueChanged); the mirror
	 * recompute reads truth and needs no before-image.
	 */
	before?: unknown[];
	/**
	 * WHERE the change comes from: the ledger's declaration kind (a component
	 * save is `keys`; a whole-record write `birth` / `replace` / `death` /
	 * `recompute`) or the cascade `hop`. REQUIRED — type AND runtime (owner
	 * ruling A4 Q3, 2026-11-13): a dispatch that names no origin, or one outside
	 * the closed set, is refused by `propagateToObservers` before any edge is
	 * looked up, never read as a component save. Read by ONE consumer: the
	 * `refresh_data` clear fires from a component save and a hop only — a
	 * whole-record write declares every key of the record, and a destructive
	 * clear riding it wiped the milestone the write itself had just copied or
	 * restored (refresh_data.ts refreshDataFiresOn). The same shape as
	 * `removed`: an optional origin would have defaulted a hand-built dispatch
	 * to the destructive door.
	 */
	origin: ObservedChangeOrigin;
}
/**
 * The two CALLER bugs `propagateToObservers` refuses before any edge is read —
 * outside its try, because neither is a recompute failure to swallow:
 *  - B6: an ambient transaction (propagation reads committed state and opens
 *    its own transactions; a write declares its change to the obligation
 *    ledger, which drains after COMMIT);
 *  - A4 Q3: a change naming no origin, or one outside the closed set — the
 *    `refresh_data` trigger would otherwise read it as a component save, the
 *    destructive door. A hand-built dispatch is never defaulted to a save.
 */
function refuseMisusedDispatch(
	observedTipo: string,
	sectionTipo: string,
	sectionId: number,
	observed: ObservedChange,
): void {
	const coordinates = { tipo: observedTipo, section_tipo: sectionTipo, section_id: sectionId };
	if (isInTransaction()) {
		throw new DedaloError('internal.invariant', {
			message: `propagateToObservers: refusing to run inside a transaction — '${observedTipo}' @ ${sectionTipo}/${sectionId}. Propagation reads committed state and opens its own transactions (B6); a write declares its change to the obligation ledger (section_record/obligation_ledger.ts), which drains after COMMIT.`,
			coordinates,
		});
	}
	if (!isObservedChangeOrigin(observed.origin)) {
		throw new DedaloError('internal.invariant', {
			message: `propagateToObservers: the change names no origin (got ${JSON.stringify(observed.origin)}) — '${observedTipo}' @ ${sectionTipo}/${sectionId}. Every dispatch states where the change comes from: one of ${[...OBSERVED_CHANGE_ORIGINS].join(' | ')} (the ledger's declaration kind, or 'hop'); a hand-built dispatch is never defaulted to a component save.`,
			coordinates,
		});
	}
}

export async function propagateToObservers(
	observedTipo: string,
	sectionTipo: string,
	sectionId: number,
	observed: ObservedChange,
	userId: number,
	now: Date = new Date(),
	cascade?: CascadeGuard,
): Promise<unknown[]> {
	// The caller's bugs, thrown before anything runs — outside the try below, so
	// a DIRECT caller (a gate, a script) sees the throw. The two production
	// callers run after COMMIT under their own catch (the ledger drain counts
	// `observers_propagation_failed`, the hop `observers_cascade_hop_failed`):
	// there a refusal is logged + counted like any failure, which is why the
	// origin set is pinned to the type (refresh_data.ts ORIGIN_KINDS) and not
	// left to a runtime refusal nobody awaits.
	refuseMisusedDispatch(observedTipo, sectionTipo, sectionId, observed);
	const observersData: unknown[] = [];
	// D2 root guard: created ONCE per user-initiated propagation and threaded
	// through every re-entry (relay/external/info hops share the visited set).
	const guard: CascadeGuard = cascade ?? {
		depth: 0,
		maxDepth: MAX_CASCADE_DEPTH,
		visited: new Set(),
		recomputed: new Set(),
		resaved: new Set(),
		chain: [`${observedTipo}@${sectionTipo}/${sectionId}`],
	};
	try {
		// Act 2 discovery: the ontology-wide subscription registry (forward
		// specs in their declared order first — the historical iteration order
		// — then reverse-only declarations). Dispatchability is the ontology's
		// decision alone: an entry with a server block fires, full stop.
		const subscriptions = await getObserverSubscriptions(observedTipo);
		if (subscriptions.length === 0) return observersData;

		// The saved data's target locators (the observable data) and — since
		// 2026-08-06 — the locators this save REMOVED. Both name records whose
		// mirrors must recompute: a removed target's mirror still lists the
		// saved record, and only visiting it can drop that dead entry. The
		// recompute is idempotent (it re-reads truth from matrix_relation_index
		// under the row lock), so visiting a record that turns out unaffected
		// costs one no-drift compute and writes nothing.
		const asTargets = (items: unknown[]): StoredLocator[] =>
			(items as StoredLocator[]).filter(
				(item) =>
					item !== null &&
					typeof item === 'object' &&
					typeof item.section_tipo === 'string' &&
					item.section_id !== undefined,
			);
		const targets = asTargets(observed.saved);
		const removedTargets = asTargets(observed.removed);
		if (removedTargets.length > 0) {
			incrementCounter('observers_removed_targets_visited', removedTargets.length);
		}

		// Recompute dedup (recomputeMirrorAndHop) lives on the GUARD: every write
		// of one transaction shares it through the ledger, so an
		// already-recomputed target is skipped across the whole operation (see
		// CascadeGuard.recomputed).
		const context: DispatchContext = {
			observedTipo,
			sectionTipo,
			sectionId,
			observed,
			targets,
			removedTargets,
			userId,
			now,
			guard,
			observersData,
		};
		for (const sub of subscriptions) {
			// ISOLATED per edge (RCZ-082/RCY-142): one edge's throw must never
			// cancel the save's later edges — logged, counted, noted on the guard.
			await isolated(
				guard,
				`edge '${sub.observerTipo}' ← '${observedTipo}' @ ${sectionTipo}/${sectionId}`,
				() => dispatchSubscription(sub, context),
			);
		}
		// The guard's OWNER records what the bound deferred: this call when it made
		// the root guard, the obligation ledger when it handed one in.
		if (cascade === undefined) {
			await settleDeferredSteps(guard, userId, now);
		}
	} catch (error) {
		reportDegraded('observers', 'propagation.failed', error);
		// Post-commit by construction (the B6 assert above): no ambient
		// transaction can be poisoned, so the swallow is the documented posture —
		// a derived recompute must never fail the write it follows. COUNTED
		// (P1-8 / DATA-29, 2026-09-03): the mirror is STORED, SEARCHABLE relation
		// data, and every other swallow in this file is loud AND counted. The
		// in-transaction rethrow lane (and its `_in_tx` counter) is gone with the
		// ledger: propagation never runs inside a transaction any more, which
		// also closed the residual deadlock window two import rows editing each
		// other's equivalence class used to open.
		incrementCounter('observers_propagation_failed');
		noteGuardFailure(
			cascade,
			`propagation of '${observedTipo}' @ ${sectionTipo}/${sectionId}`,
			error,
		);
	}
	return observersData;
}

/** What one propagation hands each of its edges (propagateToObservers → dispatchSubscription). */
interface DispatchContext {
	observedTipo: string;
	sectionTipo: string;
	sectionId: number;
	observed: ObservedChange;
	targets: StoredLocator[];
	removedTargets: StoredLocator[];
	userId: number;
	now: Date;
	guard: CascadeGuard;
	/** The info observers' same-record items (the save response's observersData). */
	observersData: unknown[];
}

/**
 * CONTAINMENT (RC deep audit RCZ-082 / RCY-142). A derived recompute is
 * post-commit and swallowed — but swallowed at the SMALLEST unit: one edge, one
 * target. A single throwing recompute (a 40P01, a pool error, a closure over
 * the wall) used to cancel every remaining target of its edge and every later
 * edge of the save, leaving those mirrors stale with nothing to say which.
 * Logged, counted `observers_propagation_failed`, and noted on the guard: the
 * obligation's dd1604 row records the failure and stays replayable.
 */
async function isolated(
	guard: CascadeGuard,
	what: string,
	work: () => Promise<unknown>,
): Promise<void> {
	try {
		await work();
	} catch (error) {
		reportDegraded('observers', 'edge.isolated_failed', error);
		console.error(
			`observer ${what} failed (isolated — the rest of the save's observers still run; this mirror is stale until replay or observer_reconcile):`,
			error,
		);
		incrementCounter('observers_propagation_failed');
		noteGuardFailure(guard, what, error);
	}
}

/** ONE subscription edge of a propagation (the body of propagateToObservers' loop). */
async function dispatchSubscription(
	sub: ObserverSubscription,
	ctx: DispatchContext,
): Promise<void> {
	const {
		observedTipo,
		sectionTipo,
		sectionId,
		observed,
		targets,
		removedTargets,
		userId,
		now,
		guard,
	} = ctx;
	const observerTipo = sub.observerTipo;
	// entryServerBlock is THE dispatchability predicate: undefined for a
	// client-only observer (most of them) AND for a malformed non-object
	// server value (build-time RED — never dispatched, never thrown on).
	const server = entryServerBlock(sub.entry);
	if (server === undefined) return;
	// No further gate: a declared server edge dispatches — the ontology
	// decides (see the header's DISPATCH RULE).

	const performFunction = server.perform?.function;
	const useObservable = server.config?.use_observable_dato === true;
	const useInverse = server.config?.use_inverse_relations === true;

	// component_info observers (incl. the state/calculation aliases):
	// recompute the widgets per target + TM row; same-record targets
	// ride the save response (see header — oracle-verified 2026-07-10).
	if ((await isInfoObserverModel(observerTipo)) && performFunction === undefined) {
		// R5 host-section law: an SQO-filter recompute searches the section
		// the registry's 4-step resolution produced (observe-entry scope →
		// forward spec → the observer's own section, virtual↔real-aware —
		// see observer_subscriptions.ts). Unresolved = step 4: REFUSE
		// LOUDLY, never guess a section (a wrong fallback would search the
		// saved record's section, wrong for a cross-section observer). The
		// validator flags the same edges RED at build/boot.
		if (isSqoFilter(server.filter) && sub.hostSection === undefined) {
			console.error(
				`observer '${observerTipo}' ← '${observedTipo}': SQO-filter edge with UNRESOLVED host section — recompute REFUSED; add a section scope (section_tipo) to the observe entry`,
			);
			incrementCounter('observers_host_section_unresolved');
			return;
		}
		ctx.observersData.push(
			...(await recomputeInfoObserver(
				observerTipo,
				sub.hostSection,
				server,
				sectionTipo,
				sectionId,
				{ saved: targets, removed: removedTargets },
				userId,
				now,
				guard,
			)),
		);
		return;
	}

	// DEFAULT branch, filter:false → PHP re-saves the observer on the
	// changed record. ORACLE-VERIFIED NO-OP for the hi family on this
	// install (an rsc36 save leaves rsc860's relation_search untouched —
	// pinned in the observer differential), so TS matches the no-op.
	// DISTINCT from `filter` ABSENT + config, the relay below — the two
	// shapes were previously indistinguishable here.
	if (performFunction === undefined && server.filter === false) {
		return;
	}

	// D1 — THE TRIGGER RELAY (PHP's DEFAULT observer branch, v6
	// class.component_common.php:1651-1660 → Save() :1306 →
	// propagate_to_observers :1372): no `perform`, `filter` ABSENT
	// (filter:false is the written-out terminal no-op ABOVE), a config
	// naming use_observable_dato, observer not an info model (handled
	// earlier). PHP reads the observer's value, sets observable_dato =
	// the value WITH REFERENCES and re-SAVES the observer PURELY to
	// re-enter propagation — the value never changes; the branch is a
	// dependency EDGE (numisdata161→numisdata36, tch241→tch40; the
	// ontology's own comment documents the chain: numisdata161 saves →
	// fires numisdata36 → fires numisdata77). TS models it as
	// write:'none' + payload 'with references' — NO TM row, NO dd197/
	// dd201 bump, NO live write (deliberate divergence from PHP's
	// re-save side effects: WC-2026-08-02-observer-relay-writes-nothing)
	// — re-entering through the D2 bounded dispatch.
	//
	// GENERALIZED 2026-10-31 (portal order model — dated addendum on
	// WC-2026-08-02-observer-relay-writes-nothing): PHP's branch is a
	// RE-SAVE, and a re-save runs the observer's own save rules. TS now
	// honours that half too: per target, BEFORE the hop, the observer's
	// stored value passes through the record-write chokepoint's key save
	// rules (resaveObserverThroughSaveRules) and is written back ONLY when
	// they change it — today one rule, a declared-order portal re-sorted.
	// Identity rules (every key without `order`: numisdata161→numisdata36
	// and every other shipped relay edge) still write NOTHING. And the
	// branch accepts the INVERSE resolver (`use_inverse_relations`): the
	// targets are the records that REFERENCE the saved one through the
	// edge's `via` (its hosts) — the shape of the order-derived edges
	// (observer_subscriptions.ts pass 4), whose observer re-sorts when a
	// linked record's ordering column changes. `use_observable_dato` wins
	// over `use_inverse_relations` when both are set (the resolver table's
	// precedence, external_laws/resolvers.ts resolverOfConfig).
	if (
		performFunction === undefined &&
		server.filter === undefined &&
		(useObservable || useInverse)
	) {
		const relayTargets: { section_tipo?: unknown; section_id?: unknown }[] = [];
		if (useObservable) {
			// Removed targets relay too: the hop re-reads the target's CURRENT
			// value with references and re-enters propagation there, which is
			// how the split-off half of an equivalence class gets reached.
			relayTargets.push(...targets, ...removedTargets);
			if (server.config?.use_self_section === true) {
				relayTargets.push({ section_tipo: sectionTipo, section_id: sectionId });
			}
		} else {
			// The inverse lookup through the edge's `via` (exact) — unfiltered
			// when the edge names none (PHP get_inverse_references). The hosts of
			// the SAVED record: the removed half names records the saved one
			// stopped pointing at, which says nothing about who points at it.
			const { inverseHostTargets } = await import('./external_laws/resolvers.ts');
			relayTargets.push(
				...(await inverseHostTargets(
					observerTipo,
					{ section_tipo: sectionTipo, section_id: sectionId },
					sub.via,
				)),
			);
		}
		for (const step of inlineSteps(guard, 'relay', observerTipo, relayTargets)) {
			await relayTarget(step, userId, now, guard);
		}
		return;
	}

	// THE TARGET RESOLVERS (2026-10-30, external_laws/resolvers.ts): PHP
	// update_observer_data's config switch, CLOSED — self_and_observable /
	// observable / inverse / self. The shape is classified FIRST: its
	// perform is one of the closed set (set_dato_external — the mirror
	// recompute by the observer's law; refresh_data — the host clear, no
	// law, its own branch below) or a refusal, logged AND counted — the
	// bare "server shape not covered" log line is gone.
	const { classifyObserverServerShape, reportServerShapeRefusal, resolveObserverTargets } =
		await import('./external_laws/resolvers.ts');
	const shape = classifyObserverServerShape(server);
	if ('refused' in shape) {
		reportServerShapeRefusal(shape, observerTipo, observedTipo);
		return;
	}
	if (shape.perform === 'refresh_data') {
		await dispatchRefreshData(
			observerTipo,
			observedTipo,
			server,
			{ section_tipo: sectionTipo, section_id: sectionId },
			observed,
			targets,
			removedTargets,
			userId,
			now,
			guard,
		);
		return;
	}
	// set_dato_external: the observer's law — the resolvers need it (the
	// pointer of the inverse lookup, law (c)'s equivalence-class expansion).
	const { getExternalLaw, reportRefusedLaw } = await import('./external_laws/classify.ts');
	const law = await getExternalLaw(observerTipo);
	if (law.kind === 'refused') {
		// Once per edge and save: no target can run a refused law, so none is
		// resolved (the kernel refuses the same way when called directly).
		reportRefusedLaw(law, `${sectionTipo}/${sectionId} (← '${observedTipo}')`);
		return;
	}
	// ONE class memo per edge (RCZ-012): the expansion walks each dd621
	// class once and every target's seed reuses it — then the edge
	// re-checks it (recomputeEdgeTargets).
	const classes: RelatedClassMemo = new Map();
	const resolved = await resolveObserverTargets({
		observerTipo,
		observedTipo,
		server,
		law,
		saved: { section_tipo: sectionTipo, section_id: sectionId },
		observableSaved: targets,
		observableRemoved: removedTargets,
		classes,
	});
	if ('refused' in resolved) {
		reportServerShapeRefusal(resolved, observerTipo, observedTipo);
		return;
	}
	await recomputeEdgeTargets(observerTipo, resolved.targets, classes, userId, now, guard);
}

/**
 * One set_dato_external edge's recompute loop. The targets arrive in the
 * deterministic lock order (resolvers.ts sortTargets): each recompute takes the
 * target row's FOR UPDATE lock, and two concurrent recomputes of one
 * equivalence class must take its locks in the same order. Not deduplicated —
 * the guard's recompute set is the dedup (recomputeMirrorAndHop). A target in a
 * section that does not host the observer is the kernel's counted no-op.
 *
 * LINEAR IN THE CLASS (RCZ-012). Every target's law-(c) seed reads its dd621
 * class from the edge's memo — one walk per class, where each target used to
 * re-walk the whole class under its row lock (N targets × N nodes per save).
 * The memo is as old as its walk, so the loop ends with ONE re-walk per class
 * (equivalenceClassesMoved): a class edit committed meanwhile may have been
 * overwritten by a stale seed AFTER its own propagation ran, so a moved class
 * redoes the edge's targets on fresh per-target walks — the pre-memo
 * convergence, paid only when a class actually moved (counted
 * `observers_equivalence_class_moved`).
 */
async function recomputeEdgeTargets(
	observerTipo: string,
	edgeTargets: readonly { section_tipo?: unknown; section_id?: unknown }[],
	classes: RelatedClassMemo,
	userId: number,
	now: Date,
	guard: CascadeGuard,
): Promise<void> {
	const targets = inlineSteps(guard, 'mirror', observerTipo, edgeTargets);
	// Each target ISOLATED (RCZ-082): a throwing recompute leaves the edge's
	// other targets to run (isolated — logged, counted, noted on the guard).
	const pass = async (memo: { classes?: RelatedClassMemo }): Promise<void> => {
		for (const { sectionTipo, sectionId } of targets) {
			// the dispatch loop: a written observer hops, a no-drift one has nothing new to say
			await isolated(guard, `recompute '${observerTipo}' @ ${sectionTipo}/${sectionId}`, () =>
				recomputeMirrorAndHop(
					observerTipo,
					sectionTipo,
					sectionId,
					userId,
					now,
					guard,
					'on-write',
					memo,
				),
			);
		}
	};
	if (targets.length === 0) return;
	await pass({ classes });
	if (classes.size === 0) return;
	if (!(await equivalenceClassesMoved(classes))) return;
	incrementCounter('observers_equivalence_class_moved');
	// Not truth any more: the earlier recomputes read a class that moved.
	for (const target of targets) {
		guard.recomputed.delete(`${observerTipo}|${target.sectionTipo}|${target.sectionId}`);
	}
	await pass({});
}

/** The operation's inline bound — planted on first use (CascadeGuard.deferral). */
function deferralOf(guard: CascadeGuard): CascadeDeferral {
	guard.deferral ??= newCascadeDeferral();
	return guard.deferral;
}

/**
 * BOUND + DEFER (RCZ-012, owner ruling 2026-12-17): ONE edge's targets as steps,
 * the ones to run inline NOW. Every branch of the dispatch that loops over
 * targets asks here (RDA-184): a step the operation already deferred is not run
 * again, one it already ran is not counted again (RDA-129), and an edge whose
 * remaining steps would take the operation past
 * `config.ops.observerInlineTargetsMax` is deferred whole — the answer is empty
 * and the guard's owner writes the steps as durable dd1604 rows before the write
 * that owed them settles (obligation_ledger.ts settleDeferredSteps).
 */
function inlineSteps(
	guard: CascadeGuard,
	kind: CascadeStepKind,
	observerTipo: string,
	targets: readonly { section_tipo?: unknown; section_id?: unknown }[],
): CascadeStep[] {
	const deferral = deferralOf(guard);
	const steps = new Map<string, CascadeStep>();
	for (const target of targets) {
		const step: CascadeStep = {
			kind,
			observerTipo,
			sectionTipo: String(target.section_tipo),
			sectionId: Number(target.section_id),
			depth: guard.depth,
			chain: guard.chain,
		};
		const key = cascadeStepKey(step);
		if (!deferral.deferred.has(key)) steps.set(key, step);
	}
	const open = [...steps.values()];
	const fresh = open.filter((step) => !stepAlreadyRan(guard, step));
	return admitInline(deferral, fresh, config.ops.observerInlineTargetsMax) ? open : [];
}

/**
 * Would the guard's own dedup answer this step without running it? The same
 * sets the runners read (recomputeDeduplicated, resaveObserverThroughSaveRules,
 * emitCascadeHop, applyRefreshDataClear). An info computation has none: it runs
 * — and costs — every time.
 */
function stepAlreadyRan(guard: CascadeGuard, step: CascadeStep): boolean {
	const slot = `${step.observerTipo}|${step.sectionTipo}|${step.sectionId}`;
	const { recomputedAt, emittedAt } = generationsOf(guard);
	const input = guard.inputSeq ?? 0;
	switch (step.kind) {
		case 'mirror':
			return guard.recomputed.has(slot) && (recomputedAt.get(slot) ?? 0) >= input;
		case 'refresh':
			return resavedSetOf(guard).has(`refresh|${slot}`);
		case 'relay': {
			const hop = `${step.observerTipo}|relay|${step.sectionTipo}|${step.sectionId}`;
			return resavedSetOf(guard).has(`resave|${slot}`) && (emittedAt.get(hop) ?? input) >= input;
		}
		default:
			return false;
	}
}

/**
 * RUN one deferred step, in the background drain (obligation_ledger.ts), under
 * the depth and chain it was deferred at — the cycle and depth refusals see the
 * whole path, deferral included (RDA-208). A mirror step hops only when it
 * WROTE, exactly as it would have inline (RDA-207).
 */
export async function runDeferredStep(
	step: CascadeStep,
	userId: number,
	now: Date,
	root: CascadeGuard,
): Promise<void> {
	resavedSetOf(root);
	generationsOf(root);
	const guard: CascadeGuard = { ...root, depth: step.depth, chain: step.chain };
	const { observerTipo, sectionTipo, sectionId } = step;
	switch (step.kind) {
		case 'mirror':
			await recomputeMirrorAndHop(
				observerTipo,
				sectionTipo,
				sectionId,
				userId,
				now,
				guard,
				'on-write',
			);
			return;
		case 'relay':
			return relayTarget(step, userId, now, guard);
		case 'refresh':
			return clearAndHop(observerTipo, step, userId, now, guard);
		default:
			await recomputeInfoTarget(observerTipo, step, userId, now, guard);
	}
}

/**
 * ONE relay target: the re-save through the observer's save rules, then the hop.
 * The re-save lives HERE, not in the hop: emitCascadeHop's leaf pre-gate drops a
 * hop into an observer nothing observes — the common case for a declared-order
 * portal — so a re-save inside the hop would never run for exactly the observers
 * that need it. ISOLATED: the re-sort is ONE derived side effect of the edge; its
 * failure (a rank search refusing a legacy array, a lock timeout on the target
 * row) must never cancel the relay hop, the remaining targets, or the save's
 * later subscriptions — logged, counted (`observers_resave_failed`), the hop
 * still owed.
 */
async function relayTarget(
	step: CascadeStep,
	userId: number,
	now: Date,
	guard: CascadeGuard,
): Promise<void> {
	const { observerTipo, sectionTipo, sectionId } = step;
	const target = { section_tipo: sectionTipo, section_id: sectionId };
	await resaveIsolated(observerTipo, target, userId, now, guard);
	await emitCascadeHop(guard, observerTipo, 'relay', sectionTipo, sectionId, userId, now);
}

/**
 * ONE external-mirror recompute and, when it wrote, the cascade hop it owes —
 * the unit of work both the dispatch loop above and the obligation ledger's
 * covered-slot recompute (a whole-record restore never writes a mirror back —
 * section_record/record_write.ts §3e) perform.
 *
 * Deduplicated on the guard (`observerTipo|section_tipo|section_id` — the
 * recompute identity): a recompute is idempotent and reads truth, so doing it
 * twice within one operation is pure waste — UNLESS its input was written by a
 * derived write AFTER it (generation-aware, CascadeGuard.generations: redone,
 * counted `observers_cascade_regenerated`). D2: a PERSISTED recompute is a
 * save — PHP's Save() re-enters propagate_to_observers, so the written observer
 * fires its own observers, bounded and post-commit — with the locators it
 * DROPPED as the hop's removed set, like any save's before-image, so an
 * observer of this mirror re-derives the records that left it. A
 * refused/withheld/no-drift recompute wrote nothing → no hop (PHP:
 * `$changed=false` skips the Save and therefore the propagation too).
 *
 * The dedup premise ("reads truth") holds because no TRANSIENT mirror value is
 * ever propagated: a restored covered slot is declared as its recompute, never
 * as a change (record_write.ts persistRestoredKeys) — else an observer of it
 * would be recomputed once on the transient value and never again.
 *
 * `hop` 'always' (the obligation ledger's covered-slot recompute): the slot
 * was written by a door that never declared it — an undelete's snapshot mirror,
 * a restored past value — so its observers were told nothing, and a no-drift
 * recompute (the written value IS truth) must hop all the same. Once per
 * operation: a recompute already done on this guard (a referencer's propagation
 * reached the slot first) is not redone, and a hop it already emitted is not
 * emitted twice.
 *
 * Returns the recompute's outcome, or `undefined` when this guard had already
 * recomputed the slot (nothing was computed by THIS call).
 */
export async function recomputeMirrorAndHop(
	observerTipo: string,
	sectionTipo: string,
	sectionId: number,
	userId: number,
	now: Date,
	guard: CascadeGuard,
	/** When the recompute hops: only after it WROTE, or ALWAYS (see above). Required — every caller states it. */
	hop: 'on-write' | 'always',
	/**
	 * The kernel's lock-wait bound (recomputeExternalRelation `lockTimeout`) —
	 * the refresh door's only — and the dispatch edge's class memo
	 * (`classes`, RCZ-012 — recomputeEdgeTargets' only).
	 */
	bound: { lockTimeout?: string; classes?: RelatedClassMemo } = {},
): Promise<ExternalRecomputeOutcome | undefined> {
	const key = `${observerTipo}|${sectionTipo}|${sectionId}`;
	const always = hop === 'always';
	const generations = generationsOf(guard);
	if (
		await recomputeDeduplicated(
			guard,
			key,
			always,
			observerTipo,
			sectionTipo,
			sectionId,
			userId,
			now,
		)
	) {
		return undefined;
	}
	// Claimed, never pre-marked (P2-12): a recompute that THROWS is released, so
	// the next reach of this slot in the operation recomputes instead of deduping.
	const outcome = await claimUntilSettled(guard.recomputed, key, () =>
		recomputeExternalRelation(
			observerTipo,
			sectionTipo,
			sectionId,
			userId,
			now,
			// The full law persists, drops included (2026-08-06). The only thing that
			// can still withhold a drop is a DEGRADED SEED, and the kernel derives
			// that for itself — see recomputeExternalRelation. A record born VERBATIM
			// in this operation keeps its snapshot's stamps (CascadeGuard.verbatim).
			{
				...verbatimStampOptions(guard, sectionTipo, sectionId),
				...lockTimeoutOption(bound),
				...(bound.classes === undefined ? {} : { classes: bound.classes }),
			},
		),
	);
	if (outcome.wrote === true) {
		// A DERIVED write: the next generation, announced by its hop.
		generations.seq += 1;
		generations.recomputedAt.set(key, generations.seq);
		await emitCascadeHop(
			guard,
			observerTipo,
			'external',
			sectionTipo,
			sectionId,
			userId,
			now,
			droppedLocatorsOf(outcome),
			generations.seq,
		);
		return outcome;
	}
	generations.recomputedAt.set(key, generations.seq);
	// STRICT host precondition: a slot stored on a record whose section does not
	// declare the observer is not that record's value — the kernel neither
	// computed nor healed it, so it is not a value with observers either. Hopping
	// would propagate its stored bytes (a restored past value, a phantom
	// referencer) as a current-state `saved` (obligation_ledger_native 16c).
	if (always && outcome.targetNotHost !== true) {
		await hopUnlessEmitted(guard, observerTipo, sectionTipo, sectionId, userId, now);
	}
	return outcome;
}

/**
 * recomputeMirrorAndHop's dedup: true when this guard already recomputed the
 * slot AND that recompute read the input that reaches it now (GENERATION-AWARE,
 * CascadeGuard.generations) — then an `always` hop rides hopRecomputedSlot and
 * nothing is recomputed. A stale earlier recompute counts a regeneration and
 * answers false (recompute again).
 */
async function recomputeDeduplicated(
	guard: CascadeGuard,
	key: string,
	always: boolean,
	observerTipo: string,
	sectionTipo: string,
	sectionId: number,
	userId: number,
	now: Date,
): Promise<boolean> {
	if (!guard.recomputed.has(key)) return false;
	if ((generationsOf(guard).recomputedAt.get(key) ?? 0) >= (guard.inputSeq ?? 0)) {
		if (always) await hopRecomputedSlot(guard, observerTipo, sectionTipo, sectionId, userId, now);
		return true;
	}
	incrementCounter('observers_cascade_regenerated');
	return false;
}

/**
 * recomputeMirrorAndHop's `hop: 'always'` on a slot this guard ALREADY
 * recomputed: the earlier recompute may have been the strict host no-op, and
 * the same "not this section's value" rule holds for the hop — so it hops only
 * on a host section (and never twice: hopUnlessEmitted).
 */
async function hopRecomputedSlot(
	guard: CascadeGuard,
	observerTipo: string,
	sectionTipo: string,
	sectionId: number,
	userId: number,
	now: Date,
): Promise<void> {
	if (!(await hostsObserver(observerTipo, sectionTipo))) return;
	await hopUnlessEmitted(guard, observerTipo, sectionTipo, sectionId, userId, now);
}

/** The locators a WRITTEN recompute dropped — the hop's removed set (its before-image); none reported = none. */
function droppedLocatorsOf(
	outcome: ExternalRecomputeOutcome,
): NonNullable<ExternalRecomputeOutcome['droppedLocators']> {
	return outcome.droppedLocators ?? [];
}

/** The kernel's `lockTimeout` option, present only when the caller bounded the wait. */
function lockTimeoutOption(bound: { lockTimeout?: string }): { lockTimeout?: string } {
	return bound.lockTimeout === undefined ? {} : { lockTimeout: bound.lockTimeout };
}

/** The kernel's host predicate (external_laws/resolvers.ts isObserverHostSection — cached ontology reads). */
async function hostsObserver(observerTipo: string, sectionTipo: string): Promise<boolean> {
	const { isObserverHostSection } = await import('./external_laws/resolvers.ts');
	return isObserverHostSection(observerTipo, sectionTipo);
}

/**
 * Is the observer a component_info (or one of its state/calculation aliases)?
 * The dispatch loop's info branch recomputes widgets; every other model is a
 * stored value. The registry import is dynamic for the alias lookup's
 * registration (see collectExternalSeed).
 */
async function isInfoObserverModel(observerTipo: string): Promise<boolean> {
	const { getComponentModel } = await import('../../components/registry.ts');
	const observerModel = await getModelByTipo(observerTipo);
	if (observerModel === null) return false;
	return (
		observerModel === 'component_info' ||
		getComponentModel(observerModel)?.alias === 'component_info'
	);
}

/** The guard's re-save set — planted on first use (CascadeGuard.resaved). */
function resavedSetOf(guard: CascadeGuard): Set<string> {
	guard.resaved ??= new Set();
	return guard.resaved;
}

/**
 * The dispatch loop's re-save of ONE relay target, ISOLATED: a throw is logged
 * with the edge and the target, counted (`observers_resave_failed` —
 * engineering/PRODUCTION.md), and swallowed, so the caller still emits the
 * target's hop and goes on to the next target and subscription. The stale
 * order it leaves is drift the `portal_declared_order` reconcile lists.
 */
async function resaveIsolated(
	observerTipo: string,
	target: { section_tipo?: unknown; section_id?: unknown },
	userId: number,
	now: Date,
	guard: CascadeGuard,
): Promise<void> {
	const address = {
		section_tipo: String(target.section_tipo),
		section_id: Number(target.section_id),
	};
	try {
		await resaveObserverThroughSaveRules(observerTipo, address, userId, now, guard);
	} catch (error) {
		reportDegraded('observers', 'resave.isolated_failed', error);
		console.error(
			`observer re-save failed (isolated) — '${observerTipo}' @ ${address.section_tipo}/${address.section_id}; the hop still runs, the order is drift for the portal_declared_order reconcile:`,
			error,
		);
		incrementCounter('observers_resave_failed');
		noteGuardFailure(
			guard,
			`re-save '${observerTipo}' @ ${address.section_tipo}/${address.section_id}`,
			error,
		);
	}
}

/** What one re-save did (resaveObserverThroughSaveRules) — the gates read it. */
export type ObserverResaveOutcome =
	/** This operation already re-saved the slot (CascadeGuard.resaved). */
	| 'deduped'
	/** The target's section does not declare the observer — not its value. */
	| 'not_host'
	/** No record, no table, or a model with no matrix column: nothing stored. */
	| 'absent'
	/**
	 * No save rule can change this key (its data tipo declares no `order` —
	 * order_locators.ts mayDeclareOrder): no transaction, no row lock, no read.
	 */
	| 'no_rule'
	/** The save rules leave the stored value as it is: nothing written. */
	| 'unchanged'
	/** The save rules changed it: written back (stamps + TM row). */
	| 'written';

/**
 * THE DEFAULT BRANCH'S RE-SAVE (portal order model, 2026-10-31 — the dated
 * addendum on WC-2026-08-02-observer-relay-writes-nothing): pass the
 * observer's STORED value on one target record through the record-write
 * chokepoint's key save rules (section_record/record_write.ts
 * applyKeySaveRules — the ONE function every key write applies) and write it
 * back ONLY when they change it. Today one rule: a declared-order portal is
 * re-sorted by its declared columns, so a change of a LINKED record's
 * ordering column (an order-derived edge, observer_subscriptions.ts pass 4)
 * re-sorts every host with no host save. Every other key: identity — no
 * write, no TM row, no stamp (the relay still writes nothing).
 *
 * Order of checks, cheapest first: the guard's own dedup (`resaved` — its
 * OWN namespace, see CascadeGuard.resaved), the host precondition (the
 * kernel's: a slot on a record whose section does not declare the observer is
 * not that record's value — never re-written), the save-rule pre-gate (a key
 * whose data tipo declares no `order` has no rule that could change it:
 * `no_rule`, no lock), then ONE transaction with the
 * target row FOR UPDATE (the mirror recompute's shape): read, rule, compare
 * (`JSON.stringify`, as the mirror's no-drift test), and on a difference the
 * write through the cascade-owned door persistObserverResaveKeys — modified
 * stamps (unless the record was born verbatim in this operation) and the
 * observer's TM pair, exactly the mirror write tail. No ledger entry: the
 * relay's own hop (the caller's next statement) re-enters propagation.
 *
 * Never inside an ambient transaction: it is reached from the dispatch loop,
 * which refuses one (B6), and opens its own.
 */
export async function resaveObserverThroughSaveRules(
	observerTipo: string,
	target: { section_tipo: string; section_id: number },
	userId: number,
	now: Date,
	guard: CascadeGuard,
): Promise<ObserverResaveOutcome> {
	const sectionTipo = target.section_tipo;
	const sectionId = target.section_id;
	const resaved = resavedSetOf(guard);
	const key = `resave|${observerTipo}|${sectionTipo}|${sectionId}`;
	if (resaved.has(key)) return 'deduped';
	// Claimed, released on a throw (P2-12): 'deduped' means a re-save that RAN.
	return claimUntilSettled(resaved, key, () =>
		resaveClaimedObserver(observerTipo, sectionTipo, sectionId, userId, now, guard),
	);
}

/** resaveObserverThroughSaveRules past its dedup — the claimed re-save. */
async function resaveClaimedObserver(
	observerTipo: string,
	sectionTipo: string,
	sectionId: number,
	userId: number,
	now: Date,
	guard: CascadeGuard,
): Promise<ObserverResaveOutcome> {
	if (!(await hostsObserver(observerTipo, sectionTipo))) return 'not_host';
	// The cheap pre-gate BEFORE the row lock: an identity-rule key (every relay
	// edge whose observer declares no order) takes no FOR UPDATE transaction and
	// does no rank work — the relay of such an edge still writes and locks nothing.
	if (!(await mayDeclareOrder(observerTipo))) return 'no_rule';
	const storage = await observerJsonbStorage(observerTipo, sectionTipo);
	if (storage === null) return 'absent';
	const { table, jsonbColumn } = storage;
	const writeTarget = { table, sectionTipo, sectionId };
	return withTransaction(async (): Promise<ObserverResaveOutcome> => {
		const stored = await readMatrixKeyForUpdate(
			table,
			sectionTipo,
			sectionId,
			jsonbColumn,
			observerTipo,
		);
		// null = no row; [] = the key is absent (nothing a rule could reorder).
		if (stored === null || stored.length === 0) return 'absent';
		const ruled = await applyKeySaveRules(writeTarget, observerTipo, stored);
		if (JSON.stringify(ruled) === JSON.stringify(stored)) return 'unchanged';
		const stamp = verbatimStampOptions(guard, sectionTipo, sectionId);
		await auditedObserverWrite(writeTarget, observerTipo, stored, userId, now, () =>
			persistObserverResaveKeys(
				writeTarget,
				[{ column: jsonbColumn, key: observerTipo, value: ruled }],
				'stamp' in stamp ? false : { userId, now },
				{ actor: userId, now },
			),
		);
		return 'written';
	});
}

/**
 * Where an observer's value is stored on a record of `sectionTipo`: the
 * section's matrix table and the observer model's JSONB column. `null` = no
 * table, no model, or a model whose column is not a matrix JSONB column
 * (nothing stored — the re-save's `absent`).
 */
async function observerJsonbStorage(
	observerTipo: string,
	sectionTipo: string,
): Promise<{ table: string; jsonbColumn: MatrixJsonbColumn } | null> {
	const table = await getMatrixTableFromTipo(sectionTipo);
	const model = await getModelByTipo(observerTipo);
	const column = model === null ? null : getColumnNameByModel(model);
	if (
		table === null ||
		column === null ||
		!(MATRIX_JSONB_COLUMNS as readonly string[]).includes(column)
	) {
		return null;
	}
	return { table, jsonbColumn: column as MatrixJsonbColumn };
}

/**
 * THE `refresh_data` DISPATCH — one edge, one save (see the header; the pure
 * half is ./refresh_data.ts). Order: the CLOSED grammar first (a refused params
 * block is logged + counted `observers_refresh_data_refused`, and nothing is
 * resolved or written — PHP ran an unknown condition as a silent no-op and
 * called any named action); then the trigger (refreshDataTrigger: the DOOR —
 * a whole-record birth/replace/death never fires the clear, counted
 * `observers_refresh_data_skipped` — then did the observed value CHANGE? an
 * unchanged re-save is counted `observers_refresh_data_unchanged` and clears
 * nothing); then the targets from the resolver table WITHOUT a law
 * (refresh_data is not a mirror); then per target the clear and, when it
 * wrote, the hop (kind 'refresh', the cleared locators as its removed set —
 * an observer of the cleared slot re-derives what left it).
 */
const REFRESH_DATA_DECLINE_COUNTER = {
	unchanged: 'observers_refresh_data_unchanged',
	skipped_origin: 'observers_refresh_data_skipped',
} as const;
async function dispatchRefreshData(
	observerTipo: string,
	observedTipo: string,
	server: NonNullable<ObserveEntry['server']>,
	saved: { section_tipo: string; section_id: number },
	change: ObservedChange,
	observableSaved: readonly StoredLocator[],
	observableRemoved: readonly StoredLocator[],
	userId: number,
	now: Date,
	guard: CascadeGuard,
): Promise<void> {
	const params = parseRefreshDataParams(server.perform?.params);
	if ('refused' in params) {
		console.error(
			`observer '${observerTipo}' ← '${observedTipo}': refresh_data params REFUSED (${params.reason}) — ${params.detail}; nothing written (counted: observers_refresh_data_refused)`,
		);
		incrementCounter('observers_refresh_data_refused');
		return;
	}
	const trigger = refreshDataTrigger(change);
	if (trigger !== 'changed') {
		incrementCounter(REFRESH_DATA_DECLINE_COUNTER[trigger]);
		return;
	}
	const { reportServerShapeRefusal, resolveObserverTargets } = await import(
		'./external_laws/resolvers.ts'
	);
	const resolved = await resolveObserverTargets({
		observerTipo,
		observedTipo,
		server,
		saved,
		observableSaved: observableSaved as ObservableTarget[],
		observableRemoved: observableRemoved as ObservableTarget[],
	});
	if ('refused' in resolved) {
		reportServerShapeRefusal(resolved, observerTipo, observedTipo);
		return;
	}
	// The grammar admits exactly one action (on_empty → empty_data), so the
	// parsed list is applied as ONE clear per target; the lock order is the
	// resolvers' (sortTargets), the dedup the guard's.
	for (const step of inlineSteps(guard, 'refresh', observerTipo, resolved.targets)) {
		// ISOLATED per target (RCZ-082): one failed clear never cancels the rest.
		await isolated(
			guard,
			`refresh_data '${observerTipo}' @ ${step.sectionTipo}/${step.sectionId}`,
			() => clearAndHop(observerTipo, step, userId, now, guard),
		);
	}
}

/** ONE refresh_data target: the clear and, when it cleared something, its hop. */
async function clearAndHop(
	observerTipo: string,
	target: { sectionTipo: string; sectionId: number },
	userId: number,
	now: Date,
	guard: CascadeGuard,
): Promise<void> {
	const { sectionTipo, sectionId } = target;
	const address = { section_tipo: sectionTipo, section_id: sectionId };
	const outcome = await applyRefreshDataClear(observerTipo, address, userId, now, guard);
	if (outcome.kind !== 'cleared') return;
	await emitCascadeHop(
		guard,
		observerTipo,
		'refresh',
		sectionTipo,
		sectionId,
		userId,
		now,
		outcome.cleared,
	);
}

/**
 * A REPLAYED clear (guard.replay) whose slot was written since the original
 * save: a TM row of the slot above `guard.replay.sinceTmId` (time_machine.ts
 * slotHasTimeMachineRowSince — the curator's later value, or the original
 * drain's own clear; ordered by id, RCZ-078). Read under the slot's row lock, so no save slips between
 * the probe and the clear.
 */
async function replaySuperseded(
	guard: CascadeGuard,
	target: { section_tipo: string; section_id: number },
	observerTipo: string,
): Promise<boolean> {
	if (guard.replay === undefined) return false;
	return slotHasTimeMachineRowSince(
		target.section_tipo,
		target.section_id,
		observerTipo,
		guard.replay.sinceTmId,
	);
}

/** What one refresh_data clear did (applyRefreshDataClear) — the gates read it. */
export type RefreshDataClearOutcome =
	/** This operation already cleared the slot (the guard's `resaved` set, own namespace). */
	| { readonly kind: 'deduped' }
	/** This operation WROTE the slot itself (the guard's `written` set): its own value stands (counted observers_refresh_data_skipped). */
	| { readonly kind: 'self_written' }
	/** The target's section does not declare the observer — not its value (counted observers_target_not_host, no log line). */
	| { readonly kind: 'not_host' }
	/** No record, no table, or a model with no matrix column: nothing stored. */
	| { readonly kind: 'absent' }
	/** The slot holds nothing: no write, no TM row (PHP saved anyway — elided). */
	| { readonly kind: 'already_empty' }
	/** A REPLAY (guard.replay) and the slot was written since the original save: not cleared from a stale payload (counted observers_refresh_data_replay_superseded). */
	| { readonly kind: 'replay_superseded' }
	/** The slot was cleared; `cleared` = the value it held (the hop's removed set). */
	| { readonly kind: 'cleared'; readonly cleared: readonly unknown[] };

/**
 * THE `refresh_data` CLEAR of ONE target (`on_empty → empty_data`): the
 * observer's stored value on the target record is replaced by `[]` — the shape
 * the save door stores when a curator empties the field — through the
 * cascade-owned door persistObserverResaveKeys (the re-save's: an observer
 * re-written by its own edge, no ledger entry; the dispatch hops it itself),
 * inside the audited tail (TM pair, baseline backfill), modified stamps unless
 * the record was born verbatim in this operation.
 *
 * Order of checks, cheapest first: the guard's dedup (`refresh|…` on the
 * `resaved` set — its own prefix, never the re-save's or the mirror's key: a
 * slot that is a cleared select is neither), the guard's `written` set (a slot
 * THIS operation wrote itself is never cleared — a CSV import row saving the
 * person and the milestone in one transaction; counted
 * `observers_refresh_data_skipped`), the HOST precondition
 * (WC-2026-10-30-observer-target-not-host — PHP wrote an empty slot onto the
 * observable's own record, a foreign section; TS counts and skips, NO log
 * line: the `use_observable_dato` row selects the person records on every
 * save, so the skip is the expected shape, not an anomaly), the storage, then
 * ONE transaction with the target row FOR UPDATE: read, and write only when
 * the slot holds something.
 *
 * Never inside an ambient transaction: reached from the dispatch loop, which
 * refuses one (B6), and opens its own. Exported for the gate.
 */
export async function applyRefreshDataClear(
	observerTipo: string,
	target: { section_tipo: string; section_id: number },
	userId: number,
	now: Date,
	guard: CascadeGuard,
): Promise<RefreshDataClearOutcome> {
	const sectionTipo = target.section_tipo;
	const sectionId = target.section_id;
	const resaved = resavedSetOf(guard);
	const key = `refresh|${observerTipo}|${sectionTipo}|${sectionId}`;
	if (resaved.has(key)) return { kind: 'deduped' };
	// Claimed, released on a throw (P2-12): 'deduped' means a clear that RAN.
	return claimUntilSettled(resaved, key, () =>
		applyClaimedRefreshClear(observerTipo, target, userId, now, guard),
	);
}

/** applyRefreshDataClear past its dedup — the claimed clear. */
async function applyClaimedRefreshClear(
	observerTipo: string,
	target: { section_tipo: string; section_id: number },
	userId: number,
	now: Date,
	guard: CascadeGuard,
): Promise<RefreshDataClearOutcome> {
	const sectionTipo = target.section_tipo;
	const sectionId = target.section_id;
	if (guard.written?.has(`${observerTipo}|${sectionTipo}|${String(sectionId)}`) === true) {
		incrementCounter('observers_refresh_data_skipped');
		return { kind: 'self_written' };
	}
	if (!(await hostsObserver(observerTipo, sectionTipo))) {
		incrementCounter('observers_target_not_host');
		return { kind: 'not_host' };
	}
	const storage = await observerJsonbStorage(observerTipo, sectionTipo);
	if (storage === null) return { kind: 'absent' };
	const { table, jsonbColumn } = storage;
	const writeTarget = { table, sectionTipo, sectionId };
	return withTransaction(async (): Promise<RefreshDataClearOutcome> => {
		const stored = await readMatrixKeyForUpdate(
			table,
			sectionTipo,
			sectionId,
			jsonbColumn,
			observerTipo,
		);
		// null = no row; [] = the key is absent or already empty: nothing to clear.
		if (stored === null) return { kind: 'absent' };
		if (stored.length === 0) return { kind: 'already_empty' };
		if (await replaySuperseded(guard, target, observerTipo)) {
			incrementCounter('observers_refresh_data_replay_superseded');
			return { kind: 'replay_superseded' };
		}
		const stamp = verbatimStampOptions(guard, sectionTipo, sectionId);
		await auditedObserverWrite(writeTarget, observerTipo, stored, userId, now, () =>
			persistObserverResaveKeys(
				writeTarget,
				[{ column: jsonbColumn, key: observerTipo, value: [] }],
				'stamp' in stamp ? false : { userId, now },
				{ actor: userId, now },
			),
		);
		return { kind: 'cleared', cleared: stored };
	});
}

/**
 * THE OBSERVER WRITE TAIL (shared by the mirror recompute, the default
 * branch's re-save and the refresh_data clear — one audit shape for every
 * cascade-owned write): the
 * observer's state BEFORE (value + its dataframe slots), a baseline TM row when
 * the record has no visible history yet (60s earlier, the dd15 pair), the
 * write itself (`write` — the caller's chokepoint door, plus whatever must
 * happen with it), then the save rows: the value written + the slots AFTER.
 * Runs inside the caller's transaction (the target row already FOR UPDATE).
 */
async function auditedObserverWrite(
	target: { table: string; sectionTipo: string; sectionId: number },
	observerTipo: string,
	existing: readonly unknown[],
	userId: number,
	now: Date,
	write: () => Promise<void>,
): Promise<void> {
	const {
		historyStamp,
		mainIdentity,
		readMainSlots,
		readMainState,
		recordMainBackfill,
		recordMainHistory,
		visibleHistoryProbe,
	} = await import('../../relations/dataframe_slots.ts');
	const identity = await mainIdentity(observerTipo, 'lg-nolan');
	const stamp = historyStamp(userId, null, now);
	// The observer's state BEFORE this write (read now, under the lock): its
	// value and its slots — an observer may carry a dataframe slot like any
	// component, and its history is two-lane like every main's
	// (relations/dataframe_slots.ts recordMainHistory).
	const before = {
		// an empty value is recorded as nothing (null), the PHP baseline shape
		value: existing.length > 0 ? [...existing] : undefined,
		slots: await readMainSlots(target, observerTipo),
	};
	// The observer mirror's PHP baseline (emptyDoorLane): its door lane is
	// backfilled even EMPTY ("it held nothing before this write"). The probe is
	// THE backfill probe (time_machine.ts hasVisibleLaneHistory): epoch-narrowed
	// (P0-14 — a DEAD generation's rows must not suppress the reborn record's
	// backfill) and visibility-narrowed (a bulk run's hidden undo-log row is not
	// the visible baseline dd15 needs).
	await recordMainBackfill(
		target,
		identity,
		before,
		{ userId, timestamp: stamp.backfillTimestamp },
		visibleHistoryProbe(target, observerTipo),
		{ emptyDoorLane: true },
	);
	await write();
	// The save rows: the value written + the slots AFTER the write.
	await recordMainHistory(
		target,
		identity,
		{ before, after: await readMainState(target, identity, before.slots.slots) },
		stamp,
	);
}

/**
 * THE ON-DEMAND REFRESH (the portal's "update external" button — the read
 * door's external_refresh.ts maybeRefreshExternal is its one caller): recompute
 * ONE external mirror from committed truth, NOW. The refresh is its own
 * logical operation, not a step of a write's propagation — so no root save's
 * obligation covers what its write owes the mirror's OWN observers.
 *
 * - LEDGERED (RCZ-087): the write goes through record_write.ts
 *   persistRefreshedMirrorKeys (the kernel's `ledgered` option), so the
 *   mirror's observers are owed by the obligation ledger — a dd1604 row in the
 *   write's own transaction, drained after COMMIT (still before this returns),
 *   settled when the drain succeeds, kept with its error and REPLAYED (next
 *   boot) when it fails or the process dies. The refresh hops nothing itself:
 *   an inline hop had no record — a crash or a failed second-order recompute
 *   lost the derived writes, and a repeat refresh found no drift to redo them.
 * - IDEMPOTENT: the result is a pure function of committed data, whoever asks.
 *   A no-drift refresh writes NOTHING (no TM row, no stamp) and owes nothing.
 * - REFUSES inside a transaction (B6, like propagation): the recompute opens
 *   its own transaction and must COMMIT before the caller reads; joining an
 *   ambient one would hold the target lock across the read and hop on
 *   uncommitted state. Thrown before anything runs — the caller's bug.
 * - Every kernel escape is in the outcome: `refusedLaw`, `targetNotHost`,
 *   `refusedBigResult`, `skippedShrink` (the caller turns them into a notice).
 *   A recompute ERROR propagates: the caller serves its read regardless and
 *   counts the failure (observers_external_refresh_failed) — nothing is
 *   swallowed here, so nothing here can hide one.
 *
 * `actor` is the requesting user: the recompute's TM rows and modified stamps
 * name who asked for it (audit honesty — the value is derived, the act is
 * theirs).
 *
 * `bound.lockTimeout` bounds the recompute's own lock waits (the kernel's
 * `lockTimeout`): past it the recompute throws SQLSTATE 55P03 having written
 * nothing — the door turns that into a retryable withheld `busy`. It bounds
 * THIS recompute's transaction only; the obligation a write owes drains after
 * COMMIT under the cascade's own (unbounded) posture — owner ruling 2026-10-30:
 * a timed-out downstream recompute would leave mirrors stale.
 */
export async function refreshExternalMirror(
	observerTipo: string,
	sectionTipo: string,
	sectionId: number,
	actor: number,
	now: Date,
	bound: { lockTimeout?: string } = {},
): Promise<ExternalRecomputeOutcome> {
	if (isInTransaction()) {
		throw new DedaloError('internal.invariant', {
			message: `refreshExternalMirror: refusing to run inside a transaction — '${observerTipo}' @ ${sectionTipo}/${sectionId}. The refresh opens its own transaction and must commit before the read that asked for it (B6).`,
			coordinates: { tipo: observerTipo, section_tipo: sectionTipo, section_id: sectionId },
		});
	}
	return recomputeExternalRelation(observerTipo, sectionTipo, sectionId, actor, now, {
		...lockTimeoutOption(bound),
		ledgered: true,
	});
}

/**
 * recomputeExternalRelation's `lockTimeout` contract: the `<digits>ms|s`
 * grammar (it is interpolated into SET LOCAL), and never inside an ambient
 * transaction — the SET LOCAL would bound the CALLER's later statements too.
 */
function assertRecomputeLockTimeout(
	lockTimeout: string | undefined,
	observerTipo: string,
	sectionTipo: string,
	sectionId: number,
): void {
	if (lockTimeout === undefined) return;
	const coordinates = { tipo: observerTipo, section_tipo: sectionTipo, section_id: sectionId };
	if (!/^[1-9]\d*(ms|s)$/.test(lockTimeout)) {
		throw new DedaloError('internal.invariant', {
			message: `recomputeExternalRelation: invalid lockTimeout '${lockTimeout}' (want <digits>ms|s) — '${observerTipo}' @ ${sectionTipo}/${sectionId}`,
			coordinates,
		});
	}
	if (isInTransaction()) {
		throw new DedaloError('internal.invariant', {
			message: `recomputeExternalRelation: a lockTimeout inside an ambient transaction would bound the caller's statements too — '${observerTipo}' @ ${sectionTipo}/${sectionId}`,
			coordinates,
		});
	}
}

/** A record born VERBATIM in this operation is recomputed without modified stamps. */
function verbatimStampOptions(
	guard: CascadeGuard,
	sectionTipo: string,
	sectionId: number,
): { stamp: false } | Record<string, never> {
	return guard.verbatim?.has(`${sectionTipo}|${String(sectionId)}`) === true
		? { stamp: false }
		: {};
}

/** The external mirror's hop, unless this operation already emitted it (the guard's visited key). */
async function hopUnlessEmitted(
	guard: CascadeGuard,
	observerTipo: string,
	sectionTipo: string,
	sectionId: number,
	userId: number,
	now: Date,
): Promise<void> {
	if (guard.visited.has(`${observerTipo}|external|${sectionTipo}|${sectionId}`)) return;
	await emitCascadeHop(guard, observerTipo, 'external', sectionTipo, sectionId, userId, now);
}

/**
 * Covered-observer detection (every external-value law — 2026-10-30): such a
 * component's stored bag is DERIVED state, never source data. With the frames
 * its dataframe slots hold for it, it is one UNIT (section_record/record_write.ts
 * §3e): a duplicate copies neither, a replace keeps the live unit, an undelete
 * writes the snapshot's back (its item ids pair its frames) — never declared,
 * always recomputed, and the recompute hops (gated by observer_reconcile_native's
 * duplicate-strip test and obligation_ledger_native cases 2b, 9, 17a–d).
 *
 * ONE predicate (external_laws/resolvers.ts isCoveredExternalObserverNode):
 * the node's law classifies as a STORED law (external_laws/classify.ts — a
 * refused node is not derived state the engine can rebuild, so it is never
 * stripped) AND some `observe` entry dispatches set_dato_external through a
 * shape the resolver table covers. The dispatch, the reconciler, the duplicate
 * strip, the restores and the refresh door share it, so "derived" cannot mean
 * two things. It reads the node's raw declaration, not the Act-2 registry: the
 * question is "is this bag derived state by declaration?".
 */
export async function isCoveredObserverTipo(tipo: string): Promise<boolean> {
	const { isCoveredExternalObserverTipo } = await import('./external_laws/resolvers.ts');
	return isCoveredExternalObserverTipo(tipo);
}

/**
 * component_info observer recompute (PHP update_observer_data for a
 * use_db_data=false compute component — oracle-verified on scratch twins
 * 2026-07-10): resolve the target records, recompute the widgets per target,
 * write ONE matrix_time_machine row each (lg-nolan, the computed live
 * shape), NEVER touch the live misc column, and return the response data
 * item for targets equal to the saved record.
 *
 * WHY WRITING ONLY HISTORY IS SOUND (P1-8 / DATA-15, 2026-09-03,
 * WC-2026-09-03-info-stored-value-never-served): a component_info value is a
 * DERIVED DISPLAY value, computed per principal at read time — the read path
 * (components/component_info/emit.ts) never serves a stored `misc` array, so
 * a Time Machine restore of one of the rows written here is INERT for what is
 * served, and the served value can never freeze at a stale snapshot. The TM
 * row remains what it is: a dated record of what the widgets computed then.
 */
async function recomputeInfoObserver(
	observerTipo: string,
	hostSectionTipo: string | undefined,
	server: NonNullable<ObserveEntry['server']>,
	savedSectionTipo: string,
	savedSectionId: number,
	observable: { saved: readonly StoredLocator[]; removed: readonly StoredLocator[] },
	userId: number,
	now: Date,
	cascade: CascadeGuard,
): Promise<unknown[]> {
	// base targets: the filter step (an SQO search over the host, else the saved
	// record); server.config then decides through the ONE resolver table below.
	const baseTargets: { sectionTipo: string; sectionId: number }[] = [];
	const filter = server.filter;
	if (isSqoFilter(filter)) {
		// PHP: every clause's q := the saved record's locator, with
		// from_component_tipo taken from the FIRST clause's last path step (the
		// portal/relation the observer's section references the record through).
		const mutated = structuredClone(filter) as Record<
			string,
			{ q?: unknown; path?: { component_tipo?: string }[] }[]
		>;
		const firstKey = Object.keys(mutated)[0];
		const clauses = firstKey !== undefined ? mutated[firstKey] : undefined;
		if (!Array.isArray(clauses) || clauses.length === 0 || clauses[0] === undefined) {
			console.error(`observer '${observerTipo}': no elements in server.filter (PHP parity skip)`);
			return [];
		}
		const firstPath = clauses[0].path;
		const fromComponentTipo = Array.isArray(firstPath)
			? firstPath[firstPath.length - 1]?.component_tipo
			: undefined;
		// The q locator is the SAVED RECORD'S ADDRESS: int, the canonical form
		// (WC-2026-08-10-section-id-int-canonical repeals the String() minting
		// that used to be needed to match the stored string bytes). The relation
		// search builder probes both typed forms of section_id, so an int q still
		// finds rows whose stored locators are the legacy strings.
		const qLocator: Record<string, unknown> = {
			section_tipo: savedSectionTipo,
			section_id: savedSectionId,
		};
		if (fromComponentTipo !== undefined) qLocator.from_component_tipo = fromComponentTipo;
		for (const clause of clauses) {
			clause.q = qLocator;
		}
		// The registry's 4-step host resolution supplies the search section; the
		// caller refused the recompute if it was unresolved (step 4 — never a
		// guessed fallback).
		if (hostSectionTipo === undefined) {
			console.error(
				`observer '${observerTipo}': SQO recompute reached with an unresolved host section — refused (defense in depth; the dispatch guard should have caught this)`,
			);
			incrementCounter('observers_host_section_unresolved');
			return [];
		}
		const searchSection = hostSectionTipo;
		const { sanitizeClientSqo } = await import('../../concepts/sqo.ts');
		const { buildSearchSql } = await import('../../search/sql_assembler.ts');
		const { runSearch } = await import('../../search/search_statement.ts');
		const sqo = sanitizeClientSqo({
			section_tipo: [searchSection],
			filter: mutated,
			limit: 1,
		});
		sqo.limit = 'all'; // PHP set_limit(0) = every referencing record
		const query = await buildSearchSql(sqo);
		const rows = (await runSearch(query)) as ({
			section_tipo: string;
			section_id: number;
		} & Record<string, unknown>)[];
		for (const row of rows) {
			baseTargets.push({ sectionTipo: row.section_tipo, sectionId: Number(row.section_id) });
		}
	} else {
		// filter:false — the observer lives on the SAME record that changed
		baseTargets.push({ sectionTipo: savedSectionTipo, sectionId: savedSectionId });
	}
	// T2-WID-1: server.config chooses the targets, as for every other observer
	// (PHP update_observer_data's one config switch) — the SAME table the
	// set_dato_external branch classifies by (external_laws/resolvers.ts).
	const { configuredInfoTargets } = await import('./external_laws/resolvers.ts');
	const targets = (
		await configuredInfoTargets({
			observerTipo,
			server,
			saved: { section_tipo: savedSectionTipo, section_id: savedSectionId },
			base: baseTargets.map((target) => ({
				section_tipo: target.sectionTipo,
				section_id: target.sectionId,
			})),
			observableSaved: observable.saved,
			observableRemoved: observable.removed,
		})
	).map((target) => ({
		sectionTipo: String(target.section_tipo),
		sectionId: Number(target.section_id),
	}));

	const responseItems: unknown[] = [];
	const run = (target: { sectionTipo: string; sectionId: number }) =>
		// ISOLATED per target (RCZ-082): one failed widget recompute never cancels the rest.
		isolated(cascade, `info '${observerTipo}' @ ${target.sectionTipo}/${target.sectionId}`, () =>
			recomputeInfoTarget(observerTipo, target, userId, now, cascade).then((items) => {
				if (!isRecord(target, savedSectionTipo, savedSectionId)) return;
				// same-record target → the save response carries the recomputed item
				// (PHP observers_data). WC-2026-08-10-section-id-int-canonical repeals
				// the "section_id STRING as PHP emits it here" law: a record address on
				// the app wire is emitted in canonical INT form; the client compares
				// section_ids loosely (same_section_id), so both forms still match.
				responseItems.push({
					section_id: target.sectionId,
					section_tipo: target.sectionTipo,
					tipo: observerTipo,
					mode: 'list',
					lang: 'lg-nolan',
					from_component_tipo: observerTipo,
					entries: items,
				});
			}),
		);
	// The SAVED record's own item rides the save response, so it never leaves the
	// request; the other records go through the operation's inline bound.
	const isSaved = (target: { sectionTipo: string; sectionId: number }) =>
		isRecord(target, savedSectionTipo, savedSectionId);
	for (const target of targets.filter(isSaved)) await run(target);
	const others = targets
		.filter((target) => !isSaved(target))
		.map((target) => ({ section_tipo: target.sectionTipo, section_id: target.sectionId }));
	for (const step of inlineSteps(cascade, 'info', observerTipo, others)) await run(step);
	return responseItems;
}

/**
 * ONE info target: compute its widgets, write the Time Machine row, hop. Returns
 * the computed entries (the save response's shape). A target that is GONE (its own
 * delete propagated, or a deferred / replayed step met a deleted record) writes no
 * row and never hops: its deletion snapshot stays its last history (RDA-682).
 */
async function recomputeInfoTarget(
	observerTipo: string,
	target: { sectionTipo: string; sectionId: number },
	userId: number,
	now: Date,
	guard: CascadeGuard,
): Promise<unknown[]> {
	const { sectionTipo, sectionId } = target;
	const items = await infoSnapshotItems(observerTipo, sectionTipo, sectionId);
	// TM row — the computed live shape (lg-nolan; PHP writes one per save;
	// the live misc column is deliberately NOT touched, matching PHP).
	const written = await withTransaction(async () => {
		if (!(await holdLiveRecord({ sectionTipo, sectionId }))) return false;
		await recordTimeMachine(
			{
				sectionTipo,
				sectionId,
				componentTipo: observerTipo,
				lang: 'lg-nolan',
				userId,
				data: nonEmptyItems(items),
			},
			dbTimestamp(now),
		);
		return true;
	});
	if (!written) {
		incrementCounter('observers_info_target_gone');
		return [];
	}
	// D2: PHP's info recompute also ends in Save() →
	// propagate_to_observers of the info component — in practice a leaf
	// (no shipped info component declares `observers`; emitCascadeHop's
	// pre-gate no-ops on leaves), carried for parity completeness.
	await emitCascadeHop(guard, observerTipo, 'info', sectionTipo, sectionId, userId, now);
	return normalizeWidgetEntryKeys(items ?? []);
}

/**
 * The widgets of one record as its HISTORY stores them: the same bytes whoever
 * saved (SEC7-106). The row is shared, so nothing of the saver may reach it —
 * and the widgets read the caller from the ambient scope as well as from their
 * context (get_coins_by_period its grants, state / media_icons / the grid
 * labels its languages), so the computation runs in a scope of its own: no
 * principal, the installation's default languages, no tool contexts
 * (`snapshot`). RDA-131.
 */
async function infoSnapshotItems(observerTipo: string, sectionTipo: string, sectionId: number) {
	const langs = {
		applicationLang: config.lang.applicationLangsDefault,
		// lang-law-exempt(observers.info_tm_default_lang): SEC7-106 canonical lg-nolan TM snapshot uses default data lang, never caller lang
		dataLang: config.lang.dataLangDefault,
	};
	return runWithRequestContext({ session: null, requestId: currentRequestId(), clientIp: '' }, () =>
		runWithRequestLangs(langs, () =>
			computeInfoWidgets(observerTipo, {
				sectionTipo,
				sectionId,
				mode: 'list',
				lang: langs.dataLang,
				snapshot: true,
			}),
		),
	);
}

/** A recompute's items for its TM row: null when there are none. */
function nonEmptyItems<T>(items: T[] | null): T[] | null {
	return items !== null && items.length > 0 ? items : null;
}

/** Whether `target` is the record at (`sectionTipo`, `sectionId`). */
function isRecord(
	target: { sectionTipo: string; sectionId: number },
	sectionTipo: string,
	sectionId: number,
): boolean {
	return target.sectionTipo === sectionTipo && target.sectionId === sectionId;
}

/**
 * The classifier refusals that are a law-less node, not a refused law (the
 * historical `observers_component_to_search_missing` family): the kernel
 * returns them as the plain counted skip, with no `refusedLaw` flag.
 */
const COUNTED_SKIP_REASONS: readonly ExternalLawRefusalReason[] = Object.freeze([
	'node_missing',
	'source_not_object',
	'component_to_search_missing',
]);

/** The numeric item `id`s of `before` that `after` no longer holds (the dropped locators). */
function droppedItemIds(before: readonly unknown[], after: readonly unknown[]): number[] {
	const idOf = (entry: unknown): number | null => {
		const id = Number((entry as { id?: unknown } | null)?.id);
		return Number.isInteger(id) && id > 0 ? id : null;
	};
	const kept = new Set(after.map(idOf));
	return before.map(idOf).filter((id): id is number => id !== null && !kept.has(id));
}

/**
 * What one external-mirror recompute did (recomputeExternalRelation's return
 * contract — see its docstring for the escapes and the before/after rule).
 */
export interface ExternalRecomputeOutcome {
	changed: boolean;
	before: number;
	after: number;
	/** Drops were withheld: this record's computed value was DEGRADED (see
	 * seedDefects). The only remaining shrink escape — there is no caller-supplied one. */
	skippedShrink?: boolean;
	/** The never-narrow escapes that degraded this record's value, verbatim —
	 * present exactly when skippedShrink is. Names the ontology to fix. */
	seedDefects?: string[];
	/**
	 * MEMBERSHIP counts, not length deltas: `dropped` = stored entries the law
	 * no longer matches, `added` = desired entries not stored yet. `before -
	 * after` cannot substitute — a 1-drop+1-add swap has an equal length and
	 * would report 0/0, which is exactly the regression shape a drop budget must
	 * catch. Present on every computed outcome (absent only on pre-compute
	 * refusals, which computed nothing).
	 */
	dropped?: number;
	added?: number;
	/**
	 * The observer's node classifies as NO stored law (external_laws/classify.ts
	 * — an ambiguous, malformed or law-less node): refused wholesale,
	 * pre-compute, never run under a fallback law. Kept distinct so callers
	 * that aggregate outcomes (the reconciler) never report such a node as
	 * clean. Replaces the Phase-0 `refusedSublaw` (both sub-laws are ported).
	 */
	refusedLaw?: { reason: ExternalLawRefusalReason };
	/**
	 * The target record's section does not HOST the observer (it is not in
	 * declaredSectionComponents(section)): a counted no-op, pre-compute — a
	 * mirror is never written onto a record whose section does not declare it.
	 */
	targetNotHost?: true;
	/**
	 * (apply mode.) The target record was not there under the lock — deleted
	 * meanwhile. Nothing written, never recreated; pure reporting (no hop).
	 */
	targetGone?: true;
	possiblyTruncated?: boolean;
	refusedBigResult?: boolean;
	/** True ONLY when a live-column write actually persisted (D2: the cascade
	 * hops on this — PHP re-propagates only after a real Save()). Absent on
	 * dry runs, refusals, no-drift skips and pure withheld shrinks. */
	wrote?: boolean;
	/**
	 * (`options.repairIndex` only — the reconcile's sweep.) The VALUE stays as
	 * stored — it agrees with the law (`changed` false), or its write is
	 * refused/withheld: the freeze, a pure degraded-value shrink (`changed`
	 * true) — but the stored `_hi` ancestor index (`relation_search[observerTipo]`)
	 * does not agree with it: a mirror the recompute wrote before CORE-2 carries
	 * a value and no index. Dry run: an apply would rewrite the index; apply: the
	 * index was rewritten (through the cascade-owned chokepoint entry, UNSTAMPED
	 * — nothing a curator sees changed). `wrote` stays absent: the value did not
	 * move, so there is nothing to hop.
	 */
	indexDrift?: boolean;
	/**
	 * (`wrote` only.) The stored locators this write DROPPED
	 * (section_record removedLocators — the ledger's one removal rule): the
	 * cascade hop propagates their removal (recomputeMirrorAndHop).
	 */
	droppedLocators?: unknown[];
}

/**
 * THE EXTERNAL-MIRROR KERNEL: the component's data := what its classified
 * value law says (external_laws/ — ONE closed classifier picks exactly one):
 *   - law (c), `inverse_search` — every record referencing (targetSection,
 *     targetId) through source.component_to_search, OR any equivalent of the
 *     target reachable through source.data_from_field (the D3 seed law,
 *     collectExternalSeed), limited to source.section_to_search; existing
 *     entries kept in stored order, new references appended;
 *   - sub-law (b), `source_overwrite` — the bag of the record the pointer
 *     component names, copied in the source's order;
 *   - sub-law (a), `observed_data` — the locators inside a same-record text's
 *     tags (document order), or a same-record relation bag copied.
 * The law computes the DESIRED set; this kernel owns everything after it: the
 * one merge (external_laws/merge.ts mergeMirror — the mirror owns its item
 * ids), the escapes, the persist, the history and the hop's dropped set.
 *
 * EXPORTED for scripts/observer_reconcile.ts: the reconciler heals mirrors
 * that doors outside the chokepoint that state they do not propagate (see
 * the module header) left stale by replaying THIS exact recompute per candidate record — one law,
 * one implementation. `write:false` = dry run (diff only, no persist/TM).
 *
 * CONCURRENCY (review 2026-07-24): the write phase runs inside ONE
 * withTransaction with the target row locked FOR UPDATE and the bag + index
 * (+ a copy law's pointer) truth RE-READ under the lock by the law itself —
 * two concurrent saves referencing the same term serialize instead of
 * last-writer-wins dropping the newer referencer, and the TM pair + live write
 * commit atomically. A copy law obeys the T1-19 lock law AFTER the target row
 * (RCY-143, RCZ-097): a record the target already references (in any relation
 * key) is read UNLOCKED — source_overwrite's source, observed_data's kept tags;
 * only a tag record it is about to ADD is read FOR KEY SHARE (exact pairs,
 * RCZ-088). The dry run stays lock-free. The adjudication
 * happens INSIDE the lock — no TOCTOU — and is MEMBERSHIP-based, so a
 * 1-drop+1-add swap is decided per entry, not by length.
 *
 * THE FULL LAW ALWAYS PERSISTS, drops included (2026-08-06). The escapes are
 * ALL derived by this kernel — there is no caller-supplied shrink switch
 * (`allowShrink` was removed; a parameter that can mean "allow" is the hole
 * that armed the 2026-08-02 wipe):
 *   1. a node no law may run on (the classifier's refusal) — refused
 *      wholesale, pre-compute → `refusedLaw`;
 *   2. a target whose section does not host the observer → `targetNotHost`
 *      (pre-compute, counted, never logged per record: every
 *      use_observable_dato edge whose saved value also names foreign records
 *      reaches it by design);
 *   3. the >2000-reference freeze, law (c) only (PHP :2087 — the copy laws
 *      never had it) → `refusedBigResult`;
 *   4. a finite non-zero `referencesLimit` → `possiblyTruncated`;
 *   5. a DEGRADED VALUE (this record's own never-narrow escapes — a degraded
 *      seed, an unreadable source node) → the drop half alone is withheld,
 *      additions still land → `skippedShrink` + `seedDefects`.
 *
 * RETURN CONTRACT: `before`/`after` always describe the FULL-LAW diff
 * (stored → the merged bag, the truth target) so a dry run, a degraded-value
 * refusal and a clean apply all report the same numbers; when
 * `skippedShrink` is set in apply mode the record actually holds
 * `before + additions` entries (drops withheld). `options` stays REQUIRED so
 * `write` intent is always stated at the call site.
 */
export async function recomputeExternalRelation(
	observerTipo: string,
	targetSection: string,
	targetId: number,
	userId: number,
	now: Date,
	options: {
		write?: boolean;
		referencesLimit?: number;
		/**
		 * `false` = write the mirror WITHOUT the owner's modified stamps: the
		 * record was born VERBATIM in this operation (CascadeGuard.verbatim — a
		 * bulk revert's undelete keeps its snapshot's stamps). Absent = stamped,
		 * like every PHP observer Save().
		 */
		stamp?: false;
		/**
		 * `true` = THE RECONCILE'S LEGACY-INDEX SWEEP: whenever the VALUE stays
		 * as stored (it agrees, the >2000 freeze, a pure degraded-value withheld
		 * shrink), also compare the stored `_hi` ancestor index with the save law's
		 * derivation and (apply) rewrite it — see `indexDrift`. Absent on the
		 * interactive propagation path ON PURPOSE: the comparison walks every
		 * mirror item's thesaurus chain (one SELECT per ancestor level per item,
		 * uncached), and under the row lock of every no-drift recompute that is
		 * N×D queries paid forever for a condition only a mirror written before
		 * CORE-2 (or a raw drift) can be in — every mirror write since derives its
		 * index in the same UPDATE. The one-off repair is the reconcile's
		 * (scripts/observer_reconcile.ts, the reconcile registry).
		 */
		repairIndex?: true;
		/**
		 * A BOUND on every lock wait of the write phase: `SET LOCAL lock_timeout`
		 * is the FIRST statement of its transaction, so the target's FOR UPDATE
		 * (and observed_data's FOR KEY SHARE on an added tag) give up past it — SQLSTATE 55P03, the
		 * transaction rolls back, nothing is written, and the error propagates
		 * to the caller. Grammar `<digits>ms|s`. Set ONLY by the read-level
		 * refresh door (refreshExternalMirror ← external_refresh.ts
		 * EXTERNAL_REFRESH_LOCK_TIMEOUT): a READ must never park a request-pool
		 * connection behind a long write. Refused inside an ambient transaction
		 * (a SET LOCAL there would outlive this recompute into the caller's).
		 */
		lockTimeout?: string;
		/** The dispatch edge's class memo (LawComputeContext.classes, RCZ-012). */
		classes?: RelatedClassMemo;
		/**
		 * `true` = THE REFRESH DOOR's write (RCZ-087; set ONLY by
		 * refreshExternalMirror): the mirror is written through the LEDGERED
		 * entry (record_write.ts persistRefreshedMirrorKeys), so its own
		 * observers are owed through a durable dd1604 obligation drained after
		 * COMMIT — the refresh has no root save whose obligation covers them.
		 * Absent = the cascade-owned entry (the caller hops the write itself).
		 */
		ledgered?: true;
	},
): Promise<ExternalRecomputeOutcome> {
	const unchanged = { changed: false, before: 0, after: 0 };
	assertRecomputeLockTimeout(options.lockTimeout, observerTipo, targetSection, targetId);
	// REFERENCES_LIMIT IS NEVER HONOURED (deliberate divergence from PHP —
	// WC-2026-08-02-observer-references-limit-not-honoured). PHP threads
	// perform.params.references_limit into the search as a naked SQL LIMIT; on
	// the write path a capped result set is indistinguishable from "these
	// records stopped referencing you", and the order-preserving merge removes
	// by OMISSION. MEASURED: tchi1/162 stores 1,023 numisdata250 locators
	// against a declared references_limit:200 — honouring the cap would
	// persist a 200-entry bag and destroy 823 locators. The recompute always
	// searches with limit:false; a caller that ever passes a finite NONZERO
	// limit is refused OUTRIGHT (counted + logged) instead of truncating — the
	// refusal is the tripwire for anyone "completing" the params port later.
	// 0 is PHP's UNCAPPED sentinel (`$sqo->set_limit($references_limit)` with
	// 0 = 'ALL', v6 :2040 — most shipped observe configs declare 0), so a
	// faithful params port passing 0 means "no limit" and falls through
	// (review 2026-08-02: refusing 0 would dead-stop every recompute
	// install-wide the day the params port lands).
	if (options.referencesLimit !== undefined && options.referencesLimit !== 0) {
		console.error(
			`observer '${observerTipo}' @ ${targetSection}/${targetId}: finite referencesLimit (${options.referencesLimit}) REFUSED — a capped recompute is possibly truncated and the merge removes by omission (tchi1/162: cap 200 would destroy 823 of 1,023 locators)`,
		);
		incrementCounter('observers_references_limit_refused');
		return { ...unchanged, possiblyTruncated: true };
	}
	// THE LAW (2026-10-30): ONE closed classifier decides which value law this
	// node's bag obeys, and refuses a node no law may run on — BEFORE any read.
	// This replaces the Phase-0 disarm that refused every `set_observed_data` /
	// `source_overwrite` node (both sub-laws are ported now): law (c) run on a
	// source_overwrite node was the measured full wipe (numisdata665/3120
	// 1077→0; exposure 118,449 + 13,357 locators), which is why the classifier
	// never falls back from one law to another — an ambiguous node is refused.
	// Observers run post-commit with errors swallowed, so a refusal is a loud
	// log + ops counter (reportRefusedLaw), never a throw. A malformed scalar
	// source (oh55 a string, oh90 a number) is one such refusal, counted under
	// the historical observers_component_to_search_missing like a missing
	// pointer — duplicate_record reaches this kernel with no try/catch.
	const { getExternalLaw, reportRefusedLaw } = await import('./external_laws/classify.ts');
	const law = await getExternalLaw(observerTipo);
	if (law.kind === 'refused') {
		reportRefusedLaw(law, `${targetSection}/${targetId}`);
		// A node with no law at all (no node, no source, no pointer) keeps its
		// historical shape — the counted skip, `unchanged` alone: there is no
		// mirror law to be refused. A node whose declared law is ambiguous or
		// malformed is a REFUSAL the aggregating callers must see.
		return COUNTED_SKIP_REASONS.includes(law.reason)
			? unchanged
			: { ...unchanged, refusedLaw: { reason: law.reason } };
	}

	const table = await getMatrixTableFromTipo(targetSection);
	if (table === null) return unchanged;

	// THE HOST PRECONDITION (2026-10-30, STRICT — owner ruling): the kernel
	// computes a mirror ONLY on records of a section that DECLARES the observer —
	// the one section census the record wipe and the covered-slot birth share
	// (declaredSectionComponents: own ∪ real subtree, so a term stored under a
	// VIRTUAL catalog section is hosted through its real section). Before the
	// copy laws ran this was harmless by accident; it is not: a
	// use_observable_dato edge's saved value names records of every section it
	// links to (the type a catalog term points at), and a copy law computed there
	// writes a mirror onto a record that never declared it. Law (c) already did,
	// measured 2026-10-30: hierarchy93 ← rsc387 onto numisdata6/tchi1/numisdata3
	// records, numisdata321 ← numisdata282 onto tchi1 — slots no edit form
	// renders. PHP instantiates the observer on any target (a WC-ledgered
	// divergence, `WC-2026-10-30-observer-target-not-host`).
	//
	// STRICT: a slot ALREADY STORED on such a record (a PHP-era orphan, a key
	// left by an ontology move, a Time Machine restore of one) is skipped too —
	// neither grown, shrunk nor healed. The section does not declare the
	// component, so it is not this section's value: nothing renders it, and a
	// recompute there is a write the record's own definition never asked for
	// (the 2026-10-30 corpus dry run wanted 742 drops on 3 such records). No
	// data is repaired either (owner ruling). A counted no-op, no lock, no read,
	// NOT logged per record: every such edge reaches it by design.
	const { externalValueLawOf, isObserverHostSection } = await import(
		'./external_laws/resolvers.ts'
	);
	if (!(await isObserverHostSection(observerTipo, targetSection))) {
		incrementCounter('observers_target_not_host');
		return { ...unchanged, targetNotHost: true };
	}

	const valueLaw = externalValueLawOf(law);
	// The recompute law over one consistent snapshot, in PIECES so the
	// degraded-value rule below decides what persists. The LAW reads the target
	// row (bag, `_hi` index, a copy law's pointer — FOR UPDATE when locked) and
	// answers the desired set; the ONE merge turns it into the bag: `kept` =
	// stored entries still wanted, `additions` = new ones with the next item ids
	// (the mirror owns its ids), `merged` = the full law, in the law's order.
	// Degraded-value merge = existing+additions.
	//
	// AS IT WILL BE STORED. Every no-drift compare below measures `merged`
	// against the STORED value, and the chokepoint stores a key through its own
	// save rules (record_write.ts applyKeySaveRules — today: a declared-order
	// portal comes back sorted). A copy law ('desired' order) builds `merged` in
	// the LAW's order, so a mirror slot that also declares an `order` would never
	// compare equal to what it stored: a TM row, a stamp and a cascade hop on
	// every recompute, a value that never converges, and a reconcile that reports
	// it drifted forever. So `merged` passes the same rules first — the compare
	// then measures what a write would actually store
	// (WC-2026-08-02-observer-relay-writes-nothing, addendum 2026-10-31).
	const ruleTarget = { table, sectionTipo: targetSection, sectionId: targetId };
	const asStored = async (value: unknown[]): Promise<unknown[]> =>
		(await applyKeySaveRules(ruleTarget, observerTipo, value)) as unknown[];
	const compute = async (lock: boolean) => {
		const result = await valueLaw.compute(law, {
			targetSection,
			targetId,
			table,
			lock,
			...(options.classes === undefined ? {} : { classes: options.classes }),
		});
		const {
			merged: lawMerged,
			kept,
			additions,
		} = mergeMirror(result.existing, result.desired, observerTipo, result.order, {
			fallbackType: result.fallbackType,
			...(result.dropSelf
				? { dropSelf: { section_tipo: targetSection, section_id: targetId } }
				: {}),
		});
		const merged = (await asStored(lawMerged)) as typeof lawMerged;
		return { ...result, merged, kept, additions };
	};

	// Dry run: diff only, no lock, no writes. Reports the FULL-LAW diff (the
	// truth target — this is the diagnostic that measured the wipe), plus
	// skippedShrink when an apply under these options would withhold drops and
	// refusedBigResult when an apply would hit the PHP >2000 freeze.
	if (options.write === false) {
		const {
			exists,
			existing,
			storedIndex,
			merged,
			kept,
			additions,
			referenceCount,
			freeze,
			defects,
		} = await compute(false);
		if (!exists) return unchanged;
		const replaced = merged;
		const changed = JSON.stringify(replaced) !== JSON.stringify(existing);
		const wouldWithhold = kept.length < existing.length && defects.length > 0;
		const wouldFreeze = changed && freeze && referenceCount > EXTERNAL_REFERENCES_FREEZE;
		// An apply that would leave the VALUE as stored — no drift, the freeze, or a
		// pure withheld shrink — is where the index sweep acts (see keepStoredValue).
		const valueStays = !changed || wouldFreeze || (wouldWithhold && additions.length === 0);
		const indexDrift =
			valueStays &&
			options.repairIndex === true &&
			(await legacyIndexDisagrees(observerTipo, existing, storedIndex));
		if (!changed) {
			return {
				changed: false,
				before: existing.length,
				after: replaced.length,
				dropped: 0,
				added: 0,
				...(indexDrift ? { indexDrift: true } : {}),
			};
		}
		return {
			changed,
			before: existing.length,
			after: replaced.length,
			dropped: existing.length - kept.length,
			added: additions.length,
			...(wouldWithhold ? { skippedShrink: true, seedDefects: [...defects] } : {}),
			...(wouldFreeze ? { refusedBigResult: true } : {}),
			...(indexDrift ? { indexDrift: true } : {}),
		};
	}

	return withTransaction(async () => {
		// THE LOCK-WAIT BOUND (the refresh door's only): the FIRST statement, so
		// every lock this transaction waits for is bounded (validated above).
		await setLocalLockTimeout(options.lockTimeout);
		// LOCK-HOLD OBSERVABILITY (review 2026-08-02): compute(true) holds the
		// target row's FOR UPDATE lock through the D3 closure walk + the uncapped
		// inverse search — on big observers (tchi1/162: 1,023 locators behind a
		// dd621 closure) that is seconds of lock hold, and under an ambient
		// import tx the lock lives until the whole row commits. Accepted trade
		// (the merge must adjudicate under the lock), but MONITORED: a slow
		// locked compute is logged + counted so contention shows up in the
		// counters page before it shows up as editor stalls.
		const lockedStart = performance.now();
		const {
			exists,
			existing,
			storedIndex,
			merged,
			kept,
			additions,
			referenceCount,
			freeze,
			defects,
			overFreeze,
		} = await compute(true);
		reportSlowLockedCompute(performance.now() - lockedStart, observerTipo, targetSection, targetId);
		// The target record does not exist (deleted, never recreated): nothing to
		// write. Flagged so a caller that asked for THIS record (the bulk refresh
		// in tool_update_cache) can tell "gone" from "no drift".
		if (!exists) return { ...unchanged, targetGone: true };
		const replaced = merged;
		// THE VALUE STAYS AS STORED (no drift, the freeze, a pure withheld shrink):
		// the VALUE not moving does not make its `_hi` index agree — a mirror
		// written before CORE-2 holds its value and no index. On the RECONCILE's
		// sweep (options.repairIndex — never the interactive path, see the option)
		// the index alone is rewritten: same value, derived index, under this lock,
		// NO stamps and no history (nothing a curator can see changed), and no hop.
		// Every branch that returns without writing the value asks it — a frozen
		// or degraded-seed mirror is exactly the one no later write re-indexes.
		const keepStoredValue = async (): Promise<{ indexDrift?: true }> => {
			if (
				options.repairIndex !== true ||
				!(await legacyIndexDisagrees(observerTipo, existing, storedIndex))
			) {
				return {};
			}
			await persistObserverMirrorKeys(
				{ table, sectionTipo: targetSection, sectionId: targetId },
				[{ column: 'relation', key: observerTipo, value: existing }],
				false,
				{ actor: userId, now },
			);
			incrementCounter('observers_index_repaired');
			return { indexDrift: true };
		};
		// FROZEN BEFORE MATERIALIZED (RCX-255): law (c)'s locked search stopped at
		// the freeze — no desired set was built, nothing is written.
		if (overFreeze === true) {
			return refuseUnmaterializedFreeze(
				{ observerTipo, targetSection, targetId, referenceCount, stored: existing.length },
				await keepStoredValue(),
			);
		}
		// No drift → no write (PHP re-saves anyway; we skip the no-op to
		// avoid TM noise — the stored VALUE converges either way).
		if (JSON.stringify(replaced) === JSON.stringify(existing)) {
			return {
				changed: false,
				before: existing.length,
				after: replaced.length,
				dropped: 0,
				added: 0,
				...(await keepStoredValue()),
			};
		}
		// BIG-RESULT FREEZE (PHP :2087 ported as a write refusal — see
		// EXTERNAL_REFERENCES_FREEZE): PHP skips the merge above 2000 results
		// and withholds the save ("avoid expensive save", changed stays false).
		// TS computes the full-law diff for honest reporting but persists
		// NOTHING — a counted, logged refusal, adjudicated inside the row lock.
		// Law (c) only (the law says so — LawComputeResult.freeze): PHP's copy
		// laws never froze, and a copied bag is bounded by its source's.
		if (exceedsReferencesFreeze(freeze, referenceCount)) {
			console.error(
				`observer '${observerTipo}' @ ${targetSection}/${targetId}: ${referenceCount} references exceed the ${EXTERNAL_REFERENCES_FREEZE}-reference freeze (PHP parity) — write REFUSED (${existing.length} stored, law wants ${replaced.length})`,
			);
			incrementCounter('observers_big_result_refused');
			return {
				changed: true,
				before: existing.length,
				after: replaced.length,
				dropped: existing.length - kept.length,
				added: additions.length,
				refusedBigResult: true,
				...(await keepStoredValue()),
			};
		}
		// DEGRADED-SEED SHRINK REFUSAL (2026-08-06) — the ONE thing that can
		// still withhold a drop, and the kernel computes it for itself. Every
		// law reports its own never-narrow escapes as `defects` (law (c)'s seed;
		// a copy law's missing source node or table), so the rule is one rule.
		//
		// It replaces the Phase-0 GROW-ONLY fail-safe (2026-08-02), whose
		// premise expired: that guard existed because the value law was known
		// TOO SMALL (the data_from_field closure was unported), so every drop
		// was suspect. The closure landed (D3 — 19,885/19,908 exact) and the
		// blanket guard became the defect: a mirror that can only grow is not a
		// mirror, and a legitimate removal was never propagated (the reported
		// numisdata36 equivalence case — measured corpus-wide 2026-08-06 as 22
		// records / 1,673 locators of accumulated wrong data, every drop
		// verified genuine).
		//
		// What remains suspect is a seed this call KNOWS it could not build:
		// a missing peer ontology node, a non-tipo data_from_field entry, a
		// malformed peer locator. Those are the measured 247,933-locator-loss
		// shape. Under grow-only they cost nothing; under the full law they
		// would be a mass delete. So the drop half — and ONLY the drop half —
		// is withheld exactly when this record's own seed was degraded.
		//
		// Deliberately NOT a caller option: `allowShrink` was removed with this
		// change (an omitted argument armed the 2026-08-02 wipe; a parameter
		// that can mean "allow" is a hole no gate can close for good). The law
		// is the law; the only escapes are the refusals the kernel derives — a
		// refused law, a target not hosting the observer, the >2000-reference
		// freeze, the refused reference cap, and this one.
		const withheld = withholdDegradedSeedShrink(
			{ existing, kept, additions, defects },
			`observer '${observerTipo}' @ ${targetSection}/${targetId}`,
		);
		// What persists: the full law, unless this record's seed was degraded —
		// then the grow-only merge (every existing entry kept in place + the
		// additions appended).
		// The withheld merge passes the save rules too (AS IT WILL BE STORED, above).
		const finalData = await persistedObserverValue(
			withheld,
			{ existing, additions, replaced },
			asStored,
		);
		if (JSON.stringify(finalData) === JSON.stringify(existing)) {
			// Pure withheld shrink: nothing to persist. `after` = the law's
			// target count (what an undegraded seed would write), like the dry run.
			return {
				changed: true,
				before: existing.length,
				after: replaced.length,
				dropped: existing.length - kept.length,
				added: additions.length,
				skippedShrink: true,
				seedDefects: [...defects],
				...(await keepStoredValue()),
			};
		}

		const { removeDataframeDataById } = await import('../../relations/save.ts');
		const target = { table, sectionTipo: targetSection, sectionId: targetId };
		// The observer write tail (auditedObserverWrite — shared with the default
		// branch's re-save): BEFORE state, baseline TM row when none, the write,
		// the save rows.
		await auditedObserverWrite(target, observerTipo, existing, userId, now, async () => {
			// Chokepoint write — its CASCADE-OWNED entry: observer value + the
			// owner's modified stamps (dd197/dd201) + the derived `relation_search`
			// of an `_hi` mirror, in ONE update, like every PHP component save. The
			// index is derived from `finalData` — what is actually STORED, a withheld
			// shrink included (CORE-2: this write used to leave an `_hi` mirror with
			// no ancestor index, so a broader-term search missed it). No ledger
			// entry: the caller's recomputeMirrorAndHop hops the written observer.
			// The REFRESH's write (options.ledgered, RCZ-087) takes the LEDGERED
			// entry instead: no caller hops it, the obligation ledger owes it.
			const persistMirror =
				options.ledgered === true ? persistRefreshedMirrorKeys : persistObserverMirrorKeys;
			await persistMirror(
				target,
				[{ column: 'relation', key: observerTipo, value: finalData.length > 0 ? finalData : [] }],
				options.stamp === false ? false : { userId, now },
				{ actor: userId, now },
			);
			// A dropped locator takes its paired frames with it (the component save's
			// remove cascade, PHP remove_dataframe_data_by_id) — else they stay in the
			// slot as orphans every later frame-lane row would record as live.
			const dropped = droppedItemIds(existing, finalData);
			await removeDataframeDataById(table, targetSection, targetId, observerTipo, dropped, userId);
		});
		// `after` = the full-law target (see the return contract). When drops
		// were withheld the record actually holds existing+additions entries.
		return {
			changed: true,
			before: existing.length,
			after: replaced.length,
			dropped: existing.length - kept.length,
			added: additions.length,
			wrote: true,
			droppedLocators: removedLocators(existing, finalData),
			...withheldShrinkFlags(withheld, defects),
		};
	});
}

/**
 * THE LOCK-WAIT BOUND (the refresh door's only), set as the transaction's
 * FIRST statement so every lock it waits for is bounded. The value was
 * validated before the transaction opened (assertRecomputeLockTimeout: a
 * `<digits>ms|s` literal), which is what makes the inline literal safe.
 */
async function setLocalLockTimeout(lockTimeout: string | undefined): Promise<void> {
	if (lockTimeout === undefined) return;
	await sql.unsafe(`SET LOCAL lock_timeout = '${lockTimeout}'`, []);
}

/** LOCK-HOLD OBSERVABILITY: a locked compute over 2s is logged + counted (observers_recompute_lock_slow). */
function reportSlowLockedCompute(
	lockedMs: number,
	observerTipo: string,
	targetSection: string,
	targetId: number,
): void {
	if (lockedMs <= 2000) return;
	console.warn(
		`observer '${observerTipo}' @ ${targetSection}/${targetId}: locked recompute took ${Math.round(lockedMs)}ms holding the row lock (counted: observers_recompute_lock_slow)`,
	);
	incrementCounter('observers_recompute_lock_slow');
}

/** The BIG-RESULT FREEZE predicate: a freezing law (c) above EXTERNAL_REFERENCES_FREEZE references. */
/**
 * The freeze refusal when law (c) stopped its locked search at FREEZE+1 hits
 * (RCX-255): the referencers were never materialized, so the outcome reports
 * the stored value unchanged (`after` = `before`) and `refusedBigResult` — the
 * same counter and log as the post-compute freeze, with the count a floor.
 */
function refuseUnmaterializedFreeze(
	at: {
		observerTipo: string;
		targetSection: string;
		targetId: number;
		referenceCount: number;
		stored: number;
	},
	index: { indexDrift?: true },
): ExternalRecomputeOutcome {
	console.error(
		`observer '${at.observerTipo}' @ ${at.targetSection}/${at.targetId}: more than ${EXTERNAL_REFERENCES_FREEZE} references (search stopped at ${at.referenceCount}) — write REFUSED before materializing (${at.stored} stored)`,
	);
	incrementCounter('observers_big_result_refused');
	return {
		changed: false,
		before: at.stored,
		after: at.stored,
		dropped: 0,
		added: 0,
		refusedBigResult: true,
		...index,
	};
}

/**
 * What an observer write persists: the full law (`replaced`), or — when this
 * record's degraded seed withheld the drops — the grow-only merge (every
 * existing entry kept in place + the additions appended), passed through the
 * save rules AS IT WILL BE STORED.
 */
async function persistedObserverValue(
	withheld: boolean,
	values: { existing: unknown[]; additions: unknown[]; replaced: unknown[] },
	asStored: (value: unknown[]) => Promise<unknown[]>,
): Promise<unknown[]> {
	if (!withheld) return values.replaced;
	return await asStored([...values.existing, ...values.additions]);
}

function exceedsReferencesFreeze(freeze: boolean, referenceCount: number): boolean {
	return freeze && referenceCount > EXTERNAL_REFERENCES_FREEZE;
}

/**
 * The DEGRADED-SEED SHRINK REFUSAL decision (see the comment at its call
 * site): the drop half is withheld exactly when the law drops entries AND this
 * record's seed reported defects. A withheld shrink is logged and counted
 * (plus the legacy alias). Returns whether the drops are withheld.
 */
function withholdDegradedSeedShrink(
	merge: {
		existing: readonly unknown[];
		kept: readonly unknown[];
		additions: readonly unknown[];
		defects: readonly string[];
	},
	where: string,
): boolean {
	const { existing, kept, additions, defects } = merge;
	const dropped = existing.length - kept.length;
	if (dropped <= 0 || defects.length === 0) return false;
	console.error(
		`${where}: shrink REFUSED — DEGRADED SEED [${defects.join(', ')}] — ${dropped} stale entrie(s) kept (${existing.length} stored, law keeps ${kept.length}, +${additions.length} new); fix the peer ontology node, then re-run scripts/observer_reconcile.ts`,
	);
	incrementCounter('observers_shrink_refused_degraded_seed');
	// Legacy alias, kept so dashboards built on the old name do not read
	// as "suddenly zero" the day this ships. REMOVE after the 2026-08
	// release; the specific name above is the one to alert on.
	incrementCounter('observers_shrink_refused');
	return true;
}

/** The outcome flags of a write whose drops were withheld (none when nothing was). */
function withheldShrinkFlags(
	withheld: boolean,
	defects: readonly string[],
): { skippedShrink?: true; seedDefects?: string[] } {
	return withheld ? { skippedShrink: true, seedDefects: [...defects] } : {};
}

/** The reconcile's legacy-index question (record_write.ts hiIndexDisagrees). */
async function legacyIndexDisagrees(
	observerTipo: string,
	existing: readonly unknown[],
	storedIndex: unknown,
): Promise<boolean> {
	return hiIndexDisagrees(observerTipo, existing, storedIndex);
}

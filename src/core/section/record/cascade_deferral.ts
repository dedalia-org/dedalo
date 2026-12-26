/**
 * THE INLINE BOUND of one logical operation (RC deep audit RCZ-012, owner ruling
 * 2026-12-17; one counter for every edge kind and the whole cascade since
 * RDA-129/130/184) — the bookkeeping half: what an operation has run inline, and
 * which steps it left for the background.
 *
 * An observer edge expands to TARGETS, and each target costs a locked statement
 * or more: a mirror recompute, a widget computation, a relay hop, a
 * `refresh_data` clear. Up to `config.ops.observerInlineTargetsMax` such STEPS
 * run inside the operation; an edge that would take it past that is deferred
 * whole. A deferred step is recorded ONCE per operation however many writes
 * reach it (a delete rewriting 1,189 owners that share three terms owes three
 * recomputes), written as a dd1604 row before the write that reached it settles
 * (section_record/obligation_ledger.ts), and drained by ONE background job with
 * no bound of its own — under the depth and chain it was deferred at, so the
 * cycle and depth refusals hold across the deferral (RDA-208).
 *
 * A pure leaf: no import of the dispatch or of the ledger.
 */

/** What a step does with its target (observers.ts runDeferredStep). */
export type CascadeStepKind = 'mirror' | 'info' | 'relay' | 'refresh';

/** One observer step on one target record, with the cascade position it runs at. */
export interface CascadeStep {
	kind: CascadeStepKind;
	observerTipo: string;
	sectionTipo: string;
	sectionId: number;
	/** The hops taken to reach the edge, and their labels (CascadeGuard.depth / chain). */
	depth: number;
	chain: string[];
}

/** An operation's deferred steps as dd1604 rows: one group, an id range. */
export interface DeferredRows {
	group: string;
	firstId: number;
	lastId: number;
}

/** One operation's bound, SHARED by every guard of it (CascadeGuard.deferral). */
export interface CascadeDeferral {
	/** Steps run inline so far. */
	inline: number;
	/** True in the background drain: nothing is counted, nothing deferred again. */
	unbounded: boolean;
	/** Every step deferred by this operation, by {@link cascadeStepKey}. */
	deferred: Set<string>;
	/** Deferred steps not yet written as rows. */
	unwritten: CascadeStep[];
	/** The rows written so far, not yet handed to the background job (obligation_ledger.ts). */
	written?: DeferredRows;
}

/** A step's identity within an operation. */
export function cascadeStepKey(
	step: Pick<CascadeStep, 'kind' | 'observerTipo' | 'sectionTipo' | 'sectionId'>,
): string {
	return `${step.kind}|${step.observerTipo}|${step.sectionTipo}|${step.sectionId}`;
}

/** A fresh bound; `unbounded` for the background drain. */
export function newCascadeDeferral(unbounded = false): CascadeDeferral {
	return { inline: 0, unbounded, deferred: new Set(), unwritten: [] };
}

/**
 * ADMIT one edge's steps inline, or defer them — all or nothing, so an edge's
 * class memo and convergence re-walk stay whole. `fresh` = the edge's steps the
 * operation has neither run nor deferred yet: only those are counted. Returns
 * true when the edge runs inline.
 */
export function admitInline(
	deferral: CascadeDeferral,
	fresh: readonly CascadeStep[],
	max: number,
): boolean {
	if (deferral.unbounded || deferral.inline + fresh.length <= max) {
		deferral.inline += fresh.length;
		return true;
	}
	for (const step of fresh) {
		deferral.deferred.add(cascadeStepKey(step));
		deferral.unwritten.push(step);
	}
	return false;
}

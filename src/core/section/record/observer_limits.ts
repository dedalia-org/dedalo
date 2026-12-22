/**
 * Observer cascade depth limit — zero-import leaf shared by the dispatch
 * (`./observers.ts`) and the obligation ledger
 * (`../../section_record/obligation_ledger.ts`) without a value import edge
 * between them.
 */

/** The depth ceiling — a backstop over a measured depth-≤2 graph. Exported
 * for the depth-budget gate in observer_cascade_native.test.ts. */
export const MAX_CASCADE_DEPTH = 8;

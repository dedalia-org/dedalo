/**
 * RULES EVERY INIT ITEM OBEYS, checked where each item is built (compare.ts item(), pair.ts
 * pairItem / writtenPackageItem) — never left to a call site.
 *
 * PURE, ZERO-DEPENDENCY.
 */
import type { ItemOption } from './types';

/**
 * NO TRAP ANSWER: an option resolving `skip` drops the item and everything after it, and a dropped
 * REQUIRED item refuses the whole run (run.ts). So `skip` is offered only on an optional item —
 * checked where every item is built, never left to each call site.
 * Measured: web.logs, declaration.write and provision.apply each offered it (2026-11-28).
 */
export function assertNoSkipTrap(id: string, options: readonly ItemOption[] | undefined, optional: boolean): void {
  if (optional || options === undefined) return;
  const trap = options.find(option => option.resolves === 'skip');
  if (trap !== undefined) throw new Error(`compare: item '${id}' is required yet offers '${trap.id}' (resolves skip): skipping it would refuse the whole run`);
}

/** The same rule on a built item (pair.ts builds its items as literals). */
export function checkedItem<T extends { readonly id: string; readonly options?: readonly ItemOption[]; readonly optional: boolean }>(row: T): T {
  assertNoSkipTrap(row.id, row.options, row.optional);
  return row;
}

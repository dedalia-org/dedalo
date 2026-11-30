/**
 * RULES EVERY INIT ITEM OBEYS, checked where each item is built (compare.ts item(), pair.ts
 * pairItem / writtenPackageItem) — never left to a call site.
 *
 * PURE, ZERO-DEPENDENCY.
 */
import type { Item, ItemOption } from './types';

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

/**
 * THE SAME TRAP, ONE STEP REMOVED (review of 1f882bd3bb): run.ts drops everything that runs after
 * a skipped item, so a REQUIRED item whose `after` reaches — directly or through other items — an
 * optional item that offers `skip` is refused the moment that optional item is skipped, exactly as
 * if it offered `skip` itself. Measured 2026-10-09 and 2026-11-28: `init.keep_ref` after
 * `web.logs`. The chains found, empty when there is none; compare() refuses a list that has one.
 */
export function skipTrapChains(items: readonly (Pick<Item, 'id' | 'optional' | 'after'> & { readonly options?: readonly ItemOption[] })[]): string[] {
  const byId = new Map(items.map(row => [row.id, row]));
  const skippable = (id: string): boolean => {
    const row = byId.get(id);
    return row !== undefined && row.optional && (row.options ?? []).some(option => option.resolves === 'skip');
  };
  const chains: string[] = [];
  for (const row of items) {
    if (row.optional) continue;
    const seen = new Set<string>();
    const queue = [...row.after];
    while (queue.length > 0) {
      const id = queue.shift() as string;
      if (seen.has(id)) continue;
      seen.add(id);
      if (skippable(id)) chains.push(`required '${row.id}' runs after optional '${id}', which may be skipped: skipping it would refuse the whole run`);
      queue.push(...(byId.get(id)?.after ?? []));
    }
  }
  return chains;
}

/** What the explanation rule reads of an item. */
export type ExplainedRow = Pick<Item, 'id' | 'list' | 'title'> & Partial<Pick<Item, 'why' | 'options' | 'defaultOption' | 'noRecommendation'>>;

const blank = (text: string | undefined): boolean => text === undefined || text.trim() === '';
const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * EVERY QUESTION EXPLAINS ITSELF (clarity plan §3.2; measured 2026-11-28: an operator met
 * `engine_group 'x' does not exist` and could not tell whether to create the group). The problems
 * of one item, empty when it obeys:
 *   - a DECISION states `why` it matters — not blank, not its title again;
 *   - EVERY option, on any item, states its `effect` — not blank, not its label again;
 *   - a decision marks exactly one RECOMMENDED option (`defaultOption`, one of its options), or
 *     says why init recommends none (`noRecommendation`) — never both, never neither.
 */
export function explainProblems(row: ExplainedRow): string[] {
  const problems: string[] = [];
  const options = row.options ?? [];
  for (const option of options) {
    if (blank(option.effect)) problems.push(`option '${option.id}' does not say what choosing it does (effect)`);
    else if (same(option.effect, option.label)) problems.push(`option '${option.id}': its effect only repeats its label`);
  }
  if (row.list !== 'decision') return problems;
  if (blank(row.why)) problems.push('a decision must say why it matters (why)');
  else if (same(row.why as string, row.title)) problems.push('its why only repeats its title');
  if (options.length === 0) problems.push('a decision offers no option');
  const recommended = row.defaultOption !== undefined;
  const declined = !blank(row.noRecommendation);
  if (recommended && declined) problems.push('it both recommends an option and says it recommends none');
  if (!recommended && !declined) problems.push('it marks no recommended option and does not say why (defaultOption or noRecommendation)');
  if (recommended && !options.some(option => option.id === row.defaultOption)) problems.push(`its recommended option '${row.defaultOption}' is not one of its options`);
  return problems;
}

export function assertExplained(row: ExplainedRow): void {
  const problems = explainProblems(row);
  if (problems.length > 0) throw new Error(`compare: item '${row.id}' does not explain itself: ${problems.join('; ')}`);
}

/**
 * THE SAME RULE FOR A TYPED QUESTION (api_questions.ts: the database connection, the read-only
 * account, a password — asked on the terminal, never items): it says `why` it is asked — not
 * blank, not its label again, a whole sentence's worth. The problems of one, empty when it obeys.
 */
export function questionProblems(row: { readonly label: string; readonly why: string }): string[] {
  const problems: string[] = [];
  if (blank(row.label)) problems.push('a question has no label');
  if (blank(row.why)) problems.push(`question '${row.label}' does not say why it is asked (why)`);
  else if (same(row.why, row.label)) problems.push(`question '${row.label}': its why only repeats its label`);
  else if (row.why.trim().split(/\s+/).length < 6) problems.push(`question '${row.label}': its why is not an explanation (fewer than 6 words)`);
  return problems;
}

/** Every rule on a built item (pair.ts builds its items as literals). */
export function checkedItem<T extends ExplainedRow & { readonly optional: boolean }>(row: T): T {
  assertNoSkipTrap(row.id, row.options, row.optional);
  assertExplained(row);
  return row;
}

/**
 * True for a C0 control, DEL or a C1 control (U+0080–U+009F: the 8-bit CSI/OSC introducers) — what
 * must never reach a terminal or a pasted command from text another program produced.
 */
function isControl(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

/** `text` holds a control character. */
export function hasControl(text: string): boolean {
  return Array.from(text).some(isControl);
}

/** `text` without its control characters. */
export function stripControls(text: string): string {
  return Array.from(text)
    .filter(char => !isControl(char))
    .join('');
}

/**
 * `text` as ONE word of a POSIX shell command an operator may paste: itself when it is plain,
 * single-quoted otherwise (a `'` as `'\''`). null when it holds a control character: no quoting
 * makes that safe to print, so the caller states it as a fact instead of a command.
 */
export function shellWord(text: string): string | null {
  if (hasControl(text)) return null;
  if (/^[A-Za-z0-9_\/.:@%+=,-]+$/.test(text)) return text;
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

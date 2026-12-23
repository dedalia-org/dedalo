/**
 * The boolean-mode language of `q`, read ONCE for the two places that need its words: the
 * complexity bound (validators.ts fulltextQueryComplexityError) and the result preview
 * (utils/fragments.ts previewTerms). MariaDB runs `q` itself; nothing here changes what matches.
 *
 * The preview used to split on whitespace, so `+guerra`, `"guerra civil"` and `guerr*` were looked
 * for with their operators and highlighted nothing (RDA-513).
 */

/** One searched word, or one quoted phrase. */
export interface BooleanTerm {
  /** Without operators, quotes, or the trailing `*` of a prefix search. */
  readonly text: string;
  /** Behind a `-`, its own or its group's: what a hit does NOT hold. */
  readonly excluded: boolean;
}

/** Operators, then a phrase, a parenthesis, or a word. */
const TOKEN = /([+\-<>~]*)(?:"([^"]*)"|([()])|([^\s()"]+))/g;

export function booleanTerms(q: string): BooleanTerm[] {
  const terms: BooleanTerm[] = [];
  // Whether each open group is excluded; a group inside an excluded one is excluded too.
  const groups: boolean[] = [];
  for (const [, operators, phrase, paren, word] of q.matchAll(TOKEN)) {
    const excluded = operators.includes('-') || groups.at(-1) === true;
    if (paren === '(') groups.push(excluded);
    else if (paren === ')') groups.pop();
    else pushTerm(terms, phrase ?? word.replace(/\*+$/, ''), excluded);
  }
  return terms;
}

function pushTerm(terms: BooleanTerm[], raw: string, excluded: boolean): void {
  const text = raw.trim();
  if (text !== '') terms.push({ text, excluded });
}

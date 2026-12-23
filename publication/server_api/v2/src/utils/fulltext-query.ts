/**
 * The boolean-mode language of `q`, read ONCE for the two places that need its words: the
 * complexity bound (validators.ts fulltextQueryComplexityError) and the result preview
 * (utils/fragments.ts previewTerms). MariaDB runs `q` itself; nothing here changes what matches.
 *
 * The preview used to split on whitespace, so `+guerra`, `"guerra civil"` and `guerr*` were looked
 * for with their operators and highlighted nothing (RDA-513).
 */

/** One character of a word, as MariaDB splits a text into words (a `u` pattern): anything else separates. */
export const WORD_CHAR = '[\\p{L}\\p{M}\\p{N}_]';

/** One searched word, or one quoted phrase. */
export interface BooleanTerm {
  /** One word, or the words of a phrase with one space between; no operator, quote or punctuation. */
  readonly text: string;
  /** Behind a `-`, its own or its group's: what a hit does NOT hold. */
  readonly excluded: boolean;
  /** `word*`: the start of a word. */
  readonly prefix: boolean;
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
    else if (phrase !== undefined) pushTerm(terms, { text: wordsOf(phrase).join(' '), excluded, prefix: false });
    else pushWords(terms, word, excluded);
  }
  return terms;
}

function pushTerm(terms: BooleanTerm[], term: BooleanTerm): void {
  if (term.text !== '') terms.push(term);
}

/** What stands between two blanks: `abc,def*` is searched as the words `abc` and `def*` (RDA-857). */
function pushWords(terms: BooleanTerm[], token: string, excluded: boolean): void {
  const words = wordsOf(token);
  words.forEach((text, i) => {
    pushTerm(terms, { text, excluded, prefix: i === words.length - 1 && token.endsWith('*') });
  });
}

/** The words of a text, as the index splits it. */
function wordsOf(text: string): string[] {
  return text.match(new RegExp(`${WORD_CHAR}+`, 'gu')) ?? [];
}

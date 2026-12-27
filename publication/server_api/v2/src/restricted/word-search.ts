/**
 * A boolean search over a column that holds restricted passages: ONE index lookup a word, joined in
 * SQL (guard.ts askedOf puts the withheld records first).
 *
 * Never the query as it is, in one MATCH: there the index reads the list of one word, or the text of
 * the records that hold them all, by what it has of the others. `+hidden +common*` took 24 ms with
 * the hidden word in one text of 100,000 and 18 ms without it, and `"public hidden"` 47 ms against 2.
 * Every MATCH of a statement is looked up before its rows are read, whatever another one found.
 *
 * Optional words beside a required one only rank, and the rank here is not the index's
 * (search.service.ts publicScore): they are not asked. What cannot be said this way is refused with
 * a 400. The rest finds what the whole query finds in MariaDB (the root gate
 * publication_api_v2_restricted_native asks both), but for these:
 *   - `ß` in a phrase is not `ss`: `"straße alta"` misses `strasse alta`. A single word finds both.
 *   - `+d’art` with a curly apostrophe finds `art`, as `+d'art` does; MariaDB finds nothing.
 *   - `+"paz" -can* can*`: a word both excluded and optional is excluded; MariaDB lets it in.
 *   - `+the (+"civil")`: a required word that is not indexed finds nothing; MariaDB reads the group.
 */

import { ValidationError } from '../errors';
import { WORD_CHAR } from '../utils/fulltext-query';
import { wholeWordPattern } from '../utils/whole-word';

export interface Condition {
	readonly sql: string;
	readonly params: string[];
}

/** Words the index of MariaDB leaves out as it comes; under MIN_WORD_CHARS (innodb_ft_min_token_size) too. */
const UNINDEXED: ReadonlySet<string> = new Set(
	'about are com for from how that the this und was what when where who will with www'.split(' '),
);
const MIN_WORD_CHARS = 3;
/** PCRE compiles up to 64 KB, and one letter is some hundred bytes with its accents. */
const MAX_PHRASE_CHARS = 200;

const TOKENS = /\s+|"([^"]*)"|([+\-()*<>~@"])|([^\s()"+\-<>~*@]+)/g;

interface Token {
	/** A sign of the language, a phrase (`"`) or a run of anything else (`w`). */
	readonly kind: string;
	readonly text: string;
}

const refused = (what: string): ValidationError =>
	new ValidationError(
		`This column holds restricted passages, and there a search cannot use ${what}. Use words, word*, "a phrase", +, - and parentheses.`,
	);

function tokensOf(q: string): Token[] {
	const tokens: Token[] = [];
	for (const [, phrase, sign, run] of q.matchAll(TOKENS)) {
		if (phrase !== undefined) tokens.push({ kind: '"', text: phrase });
		else if (sign !== undefined) tokens.push({ kind: sign, text: sign });
		else if (run !== undefined) tokens.push({ kind: 'w', text: run });
	}
	return tokens;
}

const wordsOf = (text: string): string[] => text.match(new RegExp(`${WORD_CHAR}+`, 'gu')) ?? [];

const isIndexed = (word: string): boolean =>
	[...word].length >= MIN_WORD_CHARS && !UNINDEXED.has(word.toLowerCase());

/** The words the index has; all of them when it has none (they then match nothing, as in MariaDB). */
function indexedOf(words: string[]): string[] {
	const indexed = words.filter(isIndexed);
	return indexed.length === 0 ? words : indexed;
}

function joined(conditions: readonly Condition[], operator: 'AND' | 'OR'): Condition {
	const sql = conditions.map((condition) => condition.sql).join(` ${operator} `);
	return {
		sql: conditions.length === 1 ? sql : `(${sql})`,
		params: conditions.flatMap((condition) => condition.params),
	};
}

const NOTHING: Condition = { sql: 'FALSE', params: [] };

/** One level of the query: what stands between two parentheses, or all of it. */
class Group {
	private readonly required: Condition[] = [];
	private readonly optional: Condition[] = [];
	private readonly excluded: Condition[] = [];

	add(operator: string, conditions: Condition[]): void {
		if (operator === '') this.optional.push(...conditions);
		else if (operator === '+') this.required.push(...conditions);
		else if (conditions.length === 1) this.excluded.push(...conditions);
		else throw refused('- before words joined by punctuation');
	}

	condition(): Condition {
		const [asked, operator] =
			this.required.length > 0
				? ([this.required, 'AND'] as const)
				: ([this.optional, 'OR'] as const);
		if (asked.length === 0) {
			if (this.excluded.length === 0) throw refused('an empty group');
			return NOTHING;
		}
		const without = this.excluded.map(({ sql, params }) => ({ sql: `NOT ${sql}`, params }));
		return joined([joined(asked, operator), ...without], 'AND');
	}
}

class Reader {
	private at = 0;
	/** The lookups written so far. */
	private lookups = 0;
	constructor(
		private readonly cell: string,
		private readonly tokens: readonly Token[],
	) {}

	private take(kind: string): Token | null {
		const token = this.tokens[this.at];
		if (token?.kind !== kind) return null;
		this.at++;
		return token;
	}

	/** To the end of the query, or to the parenthesis that closes the group. */
	group(isInner: boolean): Condition {
		const group = new Group();
		while (this.at < this.tokens.length && this.tokens[this.at]?.kind !== ')') {
			const operator = (this.take('+') ?? this.take('-'))?.text ?? '';
			group.add(operator, this.operand(operator));
		}
		if ((this.take(')') !== null) !== isInner) throw refused('unbalanced parentheses');
		return group.condition();
	}

	private operand(operator: string): Condition[] {
		if (this.take('(') !== null) return [this.group(true)];
		const phrase = this.take('"');
		if (phrase !== null) return [this.phrase(phrase.text)];
		const run = this.take('w');
		if (run === null)
			throw refused(this.tokens[this.at]?.text ?? `${operator} with nothing after it`);
		return this.words(wordsOf(run.text), operator);
	}

	private words(words: string[], operator: string): Condition[] {
		const isPrefix = this.take('*') !== null;
		// Punctuation alone asks for nothing; with an operator it is not known what was meant.
		if (words.length === 0 && (isPrefix || operator !== ''))
			throw refused('an operator beside punctuation');
		const last = words.length - 1;
		const typed = words.map((word, i) => (isPrefix && i === last ? `${word}*` : word));
		return indexedOf(typed).map((word) => this.match(word));
	}

	/**
	 * Each word with one space more before it than the last, which the search does not see. MariaDB
	 * makes ONE lookup of two operands that are equal the first time a prepared statement runs, and
	 * keeps it for the next values: after `+paz +paz`, `+guerra +paz` would be read as one word. The
	 * words are parameters, not text, so that a new word is not a new statement for the server to keep.
	 */
	private match(word: string): Condition {
		return {
			sql: `MATCH(${this.cell}) AGAINST(? IN BOOLEAN MODE)`,
			params: [' '.repeat(this.lookups++) + word],
		};
	}

	/**
	 * The records of its longest word, then the phrase itself, read in the texts left. From its first
	 * indexed word on: MariaDB drops those before it (`"the war"` is `war`), and no other.
	 */
	private phrase(quoted: string): Condition {
		const all = wordsOf(quoted);
		const words = all.slice(Math.max(0, all.findIndex(isIndexed)));
		const text = words.join(' ');
		if (words.length === 0) throw refused('an empty phrase');
		if (text.length > MAX_PHRASE_CHARS)
			throw refused(`a phrase over ${MAX_PHRASE_CHARS} characters`);
		const longest = indexedOf(words).reduce((a, b) => (b.length > a.length ? b : a));
		// PCRE writes a script without its property; `text` is words, so no sign of a pattern is in it.
		const pattern = wholeWordPattern(text, false).source.replaceAll('Script=', '');
		return joined(
			[this.match(longest), { sql: `${this.cell} REGEXP ?`, params: [`(?i)${pattern}`] }],
			'AND',
		);
	}
}

/** The condition `q` puts on `cell` (a quoted column). */
export function wordSearch(cell: string, q: string): Condition {
	return new Reader(cell, tokensOf(q)).group(false);
}

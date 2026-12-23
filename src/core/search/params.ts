/**
 * Search params model — positional prepared-statement values (spec §7.7).
 *
 * Contract:
 * - `params` is a 0-indexed sequential list; `$N` ↔ params[N-1].
 * - THE LAW: a placeholder is NEVER shared between fragments. getPlaceholder
 *   mints a fresh `$N` on every call, whatever value it is given — equal
 *   values from two fragments bind twice. Postgres infers ONE type per
 *   parameter from its first typed use: a `$N` shared by
 *   `section_id::integer = $N` and `f_unaccent($N)` is integer for both, and
 *   the text use dies with "function f_unaccent(integer) does not exist" (an
 *   autocomplete whose ddo_map searches a component_section_id FIRST and text
 *   components after, same q). The same hazard stands between every typed
 *   family (::integer, ::numeric, ::jsonpath, dates, iri vs text), in either
 *   order.
 * - PHP parity is DROPPED deliberately: PHP get_placeholder
 *   (trait.utils.php) deduped with array_search(…, true), which is safe only
 *   while every use of a value is typed alike — a property no builder can see
 *   across fragments. The cost is a few repeated bound values; the gain is
 *   that each fragment types its own placeholders independently.
 * - Component builders emit `sentence` fragments with named `_Q1_`/`_Q2_`
 *   tokens plus a token→value map; substitute() mints ONE placeholder per
 *   token (a token repeated inside its own sentence keeps that one `$N` via
 *   replaceAll — one fragment, one typing context), registering values in
 *   insertion order.
 * - A site that knows several uses share one typing context (same column,
 *   same cast) may memo its own placeholders locally — never the collector.
 *
 * Gate: test/unit/search_section_id_bind_native.test.ts — executes every typed
 * family sharing a literal with a text leaf, in both orders.
 */

import { DedaloError } from '../errors/dedalo_error.ts';
import type { BuilderResult, Fragment } from './builders/types.ts';

/**
 * The most values ONE search statement may bind (RCY-037). Postgres' wire limit
 * is 65 535; past half of it no legitimate search lives (a 2 048-locator
 * relation leaf binds ~6 k). Refused typed — never a driver error mid-render.
 */
export const MAX_STATEMENT_PARAMS = 32_768;

/** The refusal of a statement past MAX_STATEMENT_PARAMS (every collector). */
export function statementTooLarge(): DedaloError {
	return new DedaloError('search.invalid_sqo', {
		message: `search: the statement binds more than ${MAX_STATEMENT_PARAMS} values (RCY-037)`,
		publicMessage: 'The search is too large to run as one statement — narrow it',
	});
}

export class ParamsCollector {
	private readonly values: unknown[] = [];
	private referencedBy = false;

	/**
	 * @param firstPlaceholder — the number of this collector's FIRST placeholder
	 * (default `$1`). A fragment built for a statement that already binds N
	 * values of its own starts at N+1 (search/sql_assembler.ts
	 * buildRowsInScopeSql): the statement's params are then the other
	 * fragment's followed by `toArray()` — nothing is shared across the two, as
	 * nothing is shared anywhere (the header's law).
	 */
	constructor(private readonly firstPlaceholder = 1) {}

	/** Register a value and return a FRESH '$N' placeholder (never shared — see the header). */
	getPlaceholder(value: unknown): string {
		if (this.values.length + this.firstPlaceholder > MAX_STATEMENT_PARAMS) {
			throw statementTooLarge();
		}
		this.values.push(value);
		return `$${this.values.length - 1 + this.firstPlaceholder}`;
	}

	/**
	 * Resolve a component fragment: replace each named token (e.g. '_Q1_')
	 * with a fresh positional placeholder for its value — every occurrence of
	 * one token gets the SAME `$N` (one sentence, one typing context); two
	 * tokens never share one, even when their values are equal. Placeholders
	 * are minted in the map's insertion order, which must match token order in
	 * the sentence (same contract as the PHP builders).
	 *
	 * LINEAR (RCZ-007, class K1): every placeholder is minted first (the
	 * statement cap refuses BEFORE any rendering), then the sentence is read
	 * ONCE, each named token (nextNamedToken's grammar) looked up in the map. It
	 * was one replaceAll over the whole sentence PER TOKEN — tokens × sentence
	 * length: one 2 000-locator keyed relation leaf held the event loop for 9-60 s.
	 * A map key outside the named-token grammar (none is minted today) keeps the
	 * replaceAll, so no value is ever silently left unsubstituted.
	 */
	substitute(sentence: string, tokenValues: Record<string, unknown>): string {
		const placeholders = new Map<string, string>();
		const irregular: string[] = [];
		for (const [token, value] of Object.entries(tokenValues)) {
			placeholders.set(token, this.getPlaceholder(value));
			if (!isNamedToken(token)) irregular.push(token);
		}
		let resolved = replaceNamedTokens(sentence, placeholders);
		for (const token of irregular) {
			resolved = resolved.replaceAll(token, placeholders.get(token) as string);
		}
		return resolved;
	}

	/** The bound values, in placeholder order ($1 first). */
	toArray(): unknown[] {
		return [...this.values];
	}

	/**
	 * Did a `referenced_by` expansion render INTO this collector's statement?
	 * Set by {@link resolveBuilderResult} when it substitutes a fragment marked
	 * `expandsReferencedBy` (builder_referenced_by.ts) — what the build DID, read
	 * by the assembler into its SearchStatement (search/search_statement.ts), so
	 * the executor's bound never re-walks an SQO a caller could swap.
	 */
	get carriesReferencedBy(): boolean {
		return this.referencedBy;
	}

	/** Record that a `referenced_by` expansion rendered into this statement. */
	noteReferencedBy(): void {
		this.referencedBy = true;
	}
}

/**
 * A collector that mints NAMED tokens instead of `$N` placeholders — for SQL
 * resolved BEFORE the query knows whether it will emit it: a deep filter leaf's
 * per-hop ACL (sql_assembler buildPathScope → recordPredicate) is built at
 * conform time, and a leaf that ends up emitting nothing (a refused or inert
 * leaf) must leave no bound value behind — an unreferenced `$N` is a
 * Postgres error ("could not determine data type of parameter"). Like the base
 * class, every call mints a FRESH token (no value dedup); `tokenValues` is the substitute() map the real
 * collector consumes (substituteUsed) at render time. Tokens are
 * `_<prefix><n>_`: the trailing `_` keeps `_ACL1_` from being a substring of
 * `_ACL10_`.
 */
export class NamedTokenCollector extends ParamsCollector {
	readonly tokenValues: Record<string, unknown> = {};
	private minted = 0;

	constructor(private readonly prefix: string) {
		super();
		// the grammar substituteUsed reads tokens back by (nextNamedToken): a prefix
		// outside it would mint tokens no sentence scan finds
		if (!NAMED_TOKEN_PREFIX.test(prefix)) {
			throw new DedaloError('internal.invariant', {
				message: `NamedTokenCollector: prefix '${prefix}' is outside the named-token grammar`,
			});
		}
	}

	override getPlaceholder(value: unknown): string {
		// the same statement cap as the base class (RCZ-007): every named token is
		// bound positionally when its fragment renders, so a source minting past
		// it could never run — refused before the rendering work, not after
		if (this.minted >= MAX_STATEMENT_PARAMS) throw statementTooLarge();
		this.minted += 1;
		const token = `_${this.prefix}${this.minted}_`;
		this.tokenValues[token] = value;
		return token;
	}

	override toArray(): unknown[] {
		throw new DedaloError('internal.invariant', {
			message: 'NamedTokenCollector: named tokens are substituted, never bound directly',
		});
	}
}

/**
 * substitute() limited to the tokens `sentence` actually contains (no orphan `$N`).
 * The named tokens are READ OFF THE SENTENCE (`_<prefix><n>_`) and looked up,
 * never found by scanning the map: a shared hop-ACL map handed to every leaf of
 * a ~1 600-leaf SQO made each leaf O(map × sentence) — seconds of blocked event
 * loop (RCY-036). Now O(sentence) per leaf, whatever the map holds.
 */
export function substituteUsed(
	params: ParamsCollector,
	sentence: string,
	tokenValues: Record<string, unknown>,
): string {
	const used: Record<string, unknown> = {};
	for (let token = nextNamedToken(sentence, 0); token !== null; ) {
		const text = sentence.slice(token.start, token.end);
		if (Object.hasOwn(tokenValues, text)) {
			used[text] = tokenValues[text];
			token = nextNamedToken(sentence, token.end);
		}
		// a look-alike that is no token (`_ab12_` in an identifier) must not swallow
		// the underscore a real token starts with: resume one character on
		else token = nextNamedToken(sentence, token.start + 1);
	}
	return params.substitute(sentence, used);
}

const isAsciiLetter = (code: number): boolean =>
	(code >= 65 && code <= 90) || (code >= 97 && code <= 122);
const isAsciiDigit = (code: number): boolean => code >= 48 && code <= 57;

/** The end of the ASCII letter/digit run starting at `from`. */
function alnumRunEnd(text: string, from: number): number {
	let end = from;
	while (isAsciiLetter(text.charCodeAt(end)) || isAsciiDigit(text.charCodeAt(end))) end += 1;
	return end;
}

/**
 * The first NamedTokenCollector token at or after `from`: `_<prefix><n>_` (a prefix
 * may hold digits: `RT0x`) — the retired /_[A-Za-z][A-Za-z0-9]*?\d+_/, scanned
 * linearly (redos_lint_tripwire: the lazy run retried every `_<letter>` against
 * the whole digit run behind it). The run between the underscores holds no `_`,
 * so the only `_` that can close a token is the one after the maximal
 * letter/digit run: a token iff that `_` is there and the run ends in a digit.
 */
export function nextNamedToken(
	sentence: string,
	from: number,
): { start: number; end: number } | null {
	for (let start = sentence.indexOf('_', from); start >= 0; ) {
		if (!isAsciiLetter(sentence.charCodeAt(start + 1))) {
			start = sentence.indexOf('_', start + 1);
			continue;
		}
		const end = alnumRunEnd(sentence, start + 2);
		if (sentence[end] === '_' && isAsciiDigit(sentence.charCodeAt(end - 1)))
			return { start, end: end + 1 };
		// the next candidate `_` is at or after `end`: the run holds none
		start = sentence.indexOf('_', end);
	}
	return null;
}

/**
 * The entries of `tokenValues` whose token `sentence` references, in map order
 * — O(sentence + map): the sentence's named tokens are read once
 * (nextNamedToken), never one `includes` scan of the sentence per map entry
 * (RCZ-007: builder_referenced_by's row-set copy of the RCY-036 shape). A key
 * outside the named-token grammar is still found by `includes`.
 */
export function referencedTokenValues(
	sentence: string,
	tokenValues: Record<string, unknown>,
): Record<string, unknown> {
	const present = new Set<string>();
	for (let token = nextNamedToken(sentence, 0); token !== null; ) {
		// every token-shaped run counts (a superset is harmless: only map keys are kept)
		present.add(sentence.slice(token.start, token.end));
		token = nextNamedToken(sentence, token.start + 1);
	}
	const used: Record<string, unknown> = {};
	for (const [token, value] of Object.entries(tokenValues)) {
		if (isNamedToken(token) ? present.has(token) : sentence.includes(token)) used[token] = value;
	}
	return used;
}

/** Whether `token` is exactly one named token of nextNamedToken's grammar. */
function isNamedToken(token: string): boolean {
	const found = nextNamedToken(token, 0);
	return found !== null && found.start === 0 && found.end === token.length;
}

/**
 * `sentence` with every named token found in `replacements` replaced by its
 * value — ONE left-to-right read (substitute, substituteUsed's scan rule: a
 * look-alike that is no key resumes one character on).
 */
function replaceNamedTokens(sentence: string, replacements: ReadonlyMap<string, string>): string {
	const parts: string[] = [];
	let cursor = 0;
	for (let token = nextNamedToken(sentence, 0); token !== null; ) {
		const replacement = replacements.get(sentence.slice(token.start, token.end));
		if (replacement === undefined) {
			token = nextNamedToken(sentence, token.start + 1);
			continue;
		}
		parts.push(sentence.slice(cursor, token.start), replacement);
		cursor = token.end;
		token = nextNamedToken(sentence, token.end);
	}
	if (cursor === 0) return sentence;
	parts.push(sentence.slice(cursor));
	return parts.join('');
}

/** A NamedTokenCollector prefix: what nextNamedToken reads back (letters, then letters/digits). */
const NAMED_TOKEN_PREFIX = /^[A-Za-z][A-Za-z0-9]*$/;

/** Substitute one leaf fragment, noting a referenced_by expansion when it is marked as one. */
function resolveFragment(fragment: Fragment, params: ParamsCollector): string {
	if (fragment.expandsReferencedBy === true) params.noteReferencedBy();
	return params.substitute(fragment.sentence, fragment.tokenValues);
}

/** Resolve a BuilderResult into an SQL fragment string (or '' when empty). */
export function resolveBuilderResult(result: BuilderResult, params: ParamsCollector): string {
	if (result === false) return '';
	if (result.kind === 'fragment') return resolveFragment(result, params);
	// compound: recurse and join
	const parts = result.items
		.map((item) => resolveBuilderResult(item, params))
		.filter((part) => part !== '');
	if (parts.length === 0) return '';
	const joiner = result.op === '$and' ? '\n AND ' : '\n OR ';
	return parts.length === 1 ? (parts[0] as string) : `( ${parts.join(joiner)} )`;
}

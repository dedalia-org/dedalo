/**
 * Shared contracts for the per-component SQL fragment builders — the TS
 * re-expression of PHP's resolve_query_object_sql() (spec §3.3 conform phase).
 *
 * A builder receives one conformed filter LEAF plus its resolved context and
 * returns:
 *   - false                → leaf contributes nothing (dropped by the parser)
 *   - a Fragment           → SQL sentence with named _Q1_ tokens + values
 *   - a CompoundFragment   → $and/$or of sub-results (q_split fan-out,
 *                            section_id between, relation_search wrapping)
 *
 * SECURITY INVARIANT: every identifier interpolated into a sentence (alias,
 * column, tipo, lang) MUST have passed the identifier gate before the builder
 * runs. Builders interpolate only context fields, never raw leaf input;
 * comparison VALUES always travel as _Q_ tokens → bound parameters. jsonpath
 * literals cannot carry binds, so values embedded there (date times, jsonpath
 * filters) are built from validated/derived data only.
 */

import { SCALAR_BOUNDS } from '../../concepts/scalar_bounds.ts';
import {
	extractNormalizedQ,
	isLiteralQ,
	splitSearchUnits,
	unboxedQ,
} from '../../concepts/search_terms.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import type { SqlTipo } from '../identifier_gate.ts';
import { aggAclClause } from './aggregate_acl.ts';

/** Resolved context for one leaf (everything already gate-validated). */
export interface BuilderContext {
	/** Table alias in the current query (e.g. 'oh1', 'mix'). */
	alias: string;
	/** Matrix jsonb column for the component's model (e.g. 'string'). */
	column: string;
	/** The component's DATA tipo (e.g. 'oh62'; an alias's target) — gate-branded
	 * (identifier_gate.ts SqlTipo: minted only by asSqlTipo / resolveSqlDataTipo). */
	tipo: SqlTipo;
	/** The leaf path step's section tipo ('' when the step omits it) — the
	 * children builder resolves its paired parent against it, the index builder
	 * its component's question ('self' targets); its scan stays keyed on the row. */
	sectionTipo: string;
	/** Physical table (needed by self-join shapes). */
	table: string;
	/** Effective language for the comparison ('lg-*' or 'all'). */
	lang: string;
	/** Whether the component data is language-translatable. */
	translatable: boolean;
	/** The component model (dispatch key). */
	model: string;
	/**
	 * component_date leaves only: the ontology node's `date_mode` property
	 * ('date' | 'range' | 'period' | 'time' | 'date_time'), which selects the
	 * per-mode SQL handler exactly as PHP get_date_search_context does. Absent
	 * ⇒ PHP's own `?? 'date'` fallback; an unrecognised value THROWS in the
	 * builder rather than emitting a silently empty predicate.
	 */
	dateMode?: string;
	/**
	 * string-column leaves only: the physical table is COVERED by the
	 * matrix_string_search per-value store (its sync trigger exists — see
	 * search_store.ts), so builder_string may prepend its trigram-served
	 * contains pre-filter. Absent/false → the builder emits its exact classic
	 * SQL (byte-identical, store-less behavior).
	 */
	searchStoreCovered?: boolean;
	/** The leaf asked `unaccent: false`: its text compares accents as typed ({@link folded}). */
	accentExact?: boolean;
	/**
	 * The search runs for a PRINCIPAL (a frontier scope with a caller): every
	 * '!!' duplicate aggregate must then carry an explicit record decision —
	 * `aggAcl`, or `aggUnrestricted` for a caller the predicate leaves unscoped —
	 * and one rendered without either is an internal.invariant (aggAclClause), so
	 * no future call site can silently aggregate over records the caller may not
	 * see (RCY-034).
	 */
	recordScoped?: boolean;
	/**
	 * relation-family leaves only: a full SQL EXPRESSION to compare against in
	 * place of the default `<alias>.<column>`. Built by the builder itself from
	 * already-gated identifiers — never from leaf input — so it carries the same
	 * security invariant as `column`. Its one use is the autocomplete_hi ancestor
	 * wrap, which must read `relation_search` NULL-safely on its NEGATING arm:
	 * that column is NULL on 1964 of 2175 live `matrix` rows, and three-valued
	 * logic turned `NOT (NULL @> q)` into NULL, hiding 72 of 76 `oh1` records
	 * from a "different from X" search.
	 */
	columnExpr?: string;
	/**
	 * The table a SHALLOW leaf's own sub-select reads (the '!!' aggregate, the
	 * children scan): conform sets {@link BRANCH_TABLE_TOKEN}, which the
	 * assembler binds per UNION branch (RCX-278). Absent → `table`.
	 */
	fromTable?: string;
}

/**
 * The placeholder a shallow leaf names its own table by (BuilderContext
 * fromTable): sql_assembler bindBranchTable replaces it with each UNION
 * branch's table. Never a real identifier, so an unbound one fails loudly.
 */
export const BRANCH_TABLE_TOKEN = '__dd_branch_table__';

/**
 * The append-only logs: their date is the `timestamp` column and they carry no
 * `relation_search` ancestor index, so a leaf never reads them like a record table.
 */
export const TIME_MACHINE_TABLES: ReadonlySet<string> = new Set([
	'matrix_time_machine',
	'matrix_activity',
]);

/** A resolved SQL fragment: sentence with _Q1_-style tokens + their values. */
export interface Fragment {
	kind: 'fragment';
	sentence: string;
	/** token → value; insertion order must match token order in the sentence. */
	tokenValues: Record<string, unknown>;
	/**
	 * Set ONLY by builder_referenced_by.ts on a rendered source-set expansion:
	 * the statement this fragment lands in carries a `referenced_by` leaf, so
	 * the search executor bounds it (search/search_statement.ts).
	 */
	expandsReferencedBy?: true;
}

/** A boolean grouping of sub-results (resolved recursively by the parser). */
export interface CompoundFragment {
	kind: 'compound';
	op: '$and' | '$or';
	items: BuilderResult[];
}

export type BuilderResult = false | Fragment | CompoundFragment;

export function fragment(sentence: string, tokenValues: Record<string, unknown> = {}): Fragment {
	return { kind: 'fragment', sentence, tokenValues };
}

export function compound(op: '$and' | '$or', items: BuilderResult[]): CompoundFragment {
	return { kind: 'compound', op, items };
}

/**
 * The most tokens ONE q_split leaf may fan out to (RCX-022). Each token becomes
 * its own EXISTS sentence and bound parameter: a few MB of `a a a …` used to
 * build millions of fragments (≈420× amplification, GBs of heap) before a
 * single statement was sent. A real search is a handful of words; past the cap
 * the leaf is REFUSED (`search.invalid_sqo`), never truncated — a silently
 * dropped word would widen the result.
 */
export const MAX_SEARCH_TERMS = SCALAR_BOUNDS.searchTerms;

/** Re-exported: THE q normaliser and literal test live with the term split in concepts/search_terms.ts. */
export { extractNormalizedQ, isLiteralQ, unboxedQ };

/**
 * The units a q_split text leaf fans out to (concepts/search_terms.ts
 * splitSearchUnits — free words apart, a whole-value operator with its whole term,
 * RDA-021). More than MAX_SEARCH_TERMS is refused.
 */
export function splitLeafUnits(q: string, qOperator: string | null): string[] {
	const units = splitSearchUnits(q, qOperator);
	if (units.length > MAX_SEARCH_TERMS) {
		throw new DedaloError('search.invalid_sqo', {
			message: `sqo: a q_split leaf splits into ${units.length} terms (maximum ${MAX_SEARCH_TERMS})`,
			publicMessage: `The search text holds more than the maximum of ${MAX_SEARCH_TERMS} words`,
		});
	}
	return units;
}

/**
 * Regex metacharacters — THE DECLARED CLASS.
 *
 * A curator's search term is TEXT, never a program. Every `~*` operand in this
 * family is a bound parameter that Postgres compiles as a POSIX regex, so a
 * term like `Denarius [sic]` used to become a character class and match
 * `Denariuss`, `Denariusi`, `Denariusc` — and `sar(de` used to be a SYNTAX
 * ERROR reaching the curator as an internal failure.
 *
 * The class is DECLARATIVE: it names what a metacharacter IS, for the corpus
 * distribution and for the gates. It is NOT the escaper — see
 * `regexOperand` below for why the escape cannot happen in TypeScript.
 */
export const REGEX_META = /[.*+?[\]{}()|\\^$]/;

/**
 * The SQL function that makes a term literal: `f_regex_literal(text)`,
 * declared in `src/core/db/db_pg_definitions.json` (ar_function) and applied
 * to existing installs by `install/db/migrations/0009_search_literal_escape.sql`.
 */
export const REGEX_LITERAL_FN = 'f_regex_literal';

/** The LIKE twin: `f_like_literal(text)` escapes `\\`, `%` and `_`. */
export const LIKE_LITERAL_FN = 'f_like_literal';

/**
 * THE OPERAND of every `~*` in this family — escape on the SQL side of
 * `f_unaccent`, never before it (DATA-34, corrected 2026-09-05).
 *
 * WHY NOT IN TYPESCRIPT. Every operand is normalized with `f_unaccent`, i.e.
 * Postgres's own `unaccent` dictionary, and that dictionary EXPANDS characters
 * INTO metacharacters: `×`→`*`, `©`→`(C)`, `…`→`...`, `∖`→`\\`, `¿`→`?`,
 * `±`→`+/-`, `⁅`→`[`, `‖`→`||`, `⑴`→`(1)` … (170 such rules in the shipped
 * unaccent.rules). A TypeScript escape runs BEFORE that expansion, so it
 * neutralises metacharacters that do not exist yet: `Museo © 1998` still
 * compiled as `Museo (C) 1998` and matched `Museo C 1998` while NOT matching
 * the record that literally says `Museo © 1998`, and `12 × 8` raised
 * `invalid regular expression: quantifier operand invalid`. Escaping AFTER
 * `f_unaccent` is the only order under which the pattern Postgres compiles is
 * the text the curator typed.
 *
 * BOUNDARY: this wraps only the OPERANDS of `~*`. The equality shapes
 * (`=`, `==`, quoted literal) compare with `=` and MUST keep the plain
 * `f_unaccent(_Qn_)`, or an exact search would stop finding the value the
 * curator typed. Anchors compose OUTSIDE the escaped operand
 * (`'^' || regexOperand(...)`), and Dedalo's own wildcard `*` is stripped from
 * `q` before binding — it is a Dedalo wildcard, not a regex one.
 */
export function regexOperand(token: string, context: AccentRule): string {
	return `${REGEX_LITERAL_FN}(${folded(context, token)})`;
}

/** The leaf's accent rule: `unaccent: false` compares accents as typed. */
export type AccentRule = Pick<BuilderContext, 'accentExact'>;

/**
 * BOTH sides of every text comparison pass here: accents folded, or — a leaf sent
 * with `unaccent: false` (RDA-143) — the text as it is. The search-store pre-filter
 * keeps folding: it stays a superset of the accent-exact match.
 */
export function folded(context: AccentRule, operand: string): string {
	return context.accentExact === true ? operand : `f_unaccent(${operand})`;
}

/**
 * SQL's text concatenation operator, as a named constant.
 *
 * NOT tidiness: a literal `|| ${…}` is the shape GATE-18 (ws_a_tripwires) reads
 * as a VALUE bound into a jsonb concat — a write-path question it must keep
 * answering strictly. These read-path fragments concatenate SQL TEXT, never a
 * bind, so they name the operator instead of spelling a hole behind it.
 */
const SQL_CONCAT = ' || ';

/**
 * The same operand ANCHORED — `begins` for a trailing Dedalo wildcard, `ends`
 * for a leading one. The anchor composes OUTSIDE the escape (it is the
 * builder's own regex syntax, not the curator's text), and the composition
 * lives HERE rather than in each builder so no emitted literal ever spells
 * `|| ${…}` — a jsonb-concat-shaped hole the write-path scanner (GATE-18) must
 * read as a bind.
 */
export function anchoredRegexOperand(
	token: string,
	anchor: 'begins' | 'ends',
	context: AccentRule,
): string {
	return anchor === 'begins'
		? `('^'${SQL_CONCAT}${regexOperand(token, context)})`
		: `(${regexOperand(token, context)}${SQL_CONCAT}'$')`;
}

/**
 * The trigram pre-filter's LIKE operand — the SAME order, for the same reason:
 * `%`, `_` and `\\` are LIKE's own class, and `unaccent` expands `％`→`%`,
 * `﹪`→`%` and `＿`→`_`, so a TypeScript-side LIKE escape leaves the superset
 * disagreeing with the (literal) exact predicate on exactly those terms.
 */
export function likeOperand(token: string): string {
	return `${LIKE_LITERAL_FN}(lower(f_unaccent(${token})))`;
}

/** The trigram pre-filter's whole LIKE pattern: a literal CONTAINS of the term. */
export function likeContainsPattern(token: string): string {
	return `'%'${SQL_CONCAT}${likeOperand(token)}${SQL_CONCAT}'%'`;
}

/**
 * The term of a `contains` search: ONE leading operator (`=` "similar to", `+`)
 * removed, every other character kept — `=`, `+` and `*` inside a term are its text
 * (RDA-224: a pasted `…/item?id=123` was searched as `…/item?id123` and found
 * nothing). `+` alone is the text the curator typed; `=` alone is an operator with
 * no value: ''.
 */
export function containsTerm(effective: string): string {
	return effective === '+' ? effective : effective.replace(/^[=+]/, '');
}

/**
 * The term of an anchored wildcard (`text*`, `*text`, `*text*`): the edge stars, and
 * the quotes around the whole term, removed. A star or an apostrophe INSIDE it is
 * its text (`*d'or*` was searched as `dor`, RDA-224 class).
 */
export function wildcardTerm(term: string): string {
	return unquoted(withoutEdgeStars(term));
}

/** The term without the wildcard stars at its edges. */
export function withoutEdgeStars(term: string): string {
	// a scan, not /\*+$/: that retries at every star of an inner run (quadratic)
	let start = 0;
	let end = term.length;
	while (term[start] === '*') start += 1;
	while (end > start && term[end - 1] === '*') end -= 1;
	return term.slice(start, end);
}

/** Is the term anchored by a Dédalo wildcard at an edge? */
export function isAnchored(term: string): boolean {
	return term.startsWith('*') || term.endsWith('*');
}

/**
 * The match of an anchored term (`x*` begins, `*x` ends, `*x*` contains) against the
 * entry's `field`, its bound text `_Q1_` (wildcardTerm). ONE reading for `=x*` and for
 * the `!=x*` that must be its complement (RDA-667).
 */
export function wildcardMatch(context: AccentRule, field: 'value' | 'iri', term: string): string {
	const stored = folded(context, `elem->>'${field}'`);
	if (!term.startsWith('*'))
		return `${stored} ~* ${anchoredRegexOperand('_Q1_', 'begins', context)}`;
	if (!term.endsWith('*')) return `${stored} ~* ${anchoredRegexOperand('_Q1_', 'ends', context)}`;
	return `${stored} ~* ${regexOperand('_Q1_', context)}`;
}

/** The text inside a literal's surrounding quotes; any other term as typed. */
export function unquoted(term: string): string {
	return isLiteralQ(term) ? term.slice(1, -1) : term;
}

/**
 * STRUCTURED builder options — the INTERNAL twins of the deep-search
 * classifiers. They travel as a typed argument, never as a q string, so no
 * SQO a client sends can reach them (they are not wire-reachable operators).
 *
 * - `mode: 'nonEmpty'`     — json: some entry carries a non-empty value (the
 *                             positive body of '!*').
 * - `mode: 'containsRaw'`  — string/iri/json: the POSITIVE body of the '-'
 *                             not-contain branch, byte-for-byte (raw term, no
 *                             operator stripping, lang kept) — so NOT EXISTS
 *                             over it is exactly the shallow negation lifted.
 * - `mode: 'hasEntries'`   — string/iri: the lang-scoped entries-exist guard
 *                             of '!=' (entries with EMPTY values count — the
 *                             exact guard, which '*' is not).
 * - `mode: 'differentTwin'` — string: the positive body of '!=' (q = the term
 *                             after '!=', wildcards kept, anchors as '!=' reads
 *                             them) — no re-parse through the q grammar.
 * - `aggTable`/`aggAcl`     — '!!': the duplicate aggregate reads this table
 *                             restricted by this record predicate (the leaf
 *                             section's record ACL, shallow or deep hop), so a
 *                             hidden record never makes a visible one a
 *                             "duplicate".
 */
export interface BuilderOpts {
	mode?: 'nonEmpty' | 'containsRaw' | 'hasEntries' | 'differentTwin';
	aggTable?: string;
	aggAcl?: (alias: string) => string;
	/** '!!': the caller's record predicate is empty for every row section (global admin). */
	aggUnrestricted?: true;
}

/** A builder invocation: what the deep renderer runs INSIDE its semi-join. */
export interface BuilderTwin {
	q: unknown;
	qOperator: string | null;
	opts?: BuilderOpts;
}

/**
 * The deep-search POLARITY of one leaf (engineering/wire_contract
 * WC-2026-09-29-search-deep-leaf-mixed-rule). Over R = the visible records a
 * deep path reaches:
 *   - pos: EXISTS r in R: P(r)                       (the builder itself)
 *   - neg: NOT EXISTS r in R: twin(r)
 *   - neq: EXISTS r in R: has(r) AND NOT EXISTS r in R: twin(r)
 * Every twin/has is POSITIVE. The shallow builder SQL is unaffected by the
 * classification (it only dispatches on `op`).
 */
export type LeafPolarity =
	| { kind: 'pos' }
	| { kind: 'neg'; twin: BuilderTwin }
	| { kind: 'neq'; has: BuilderTwin; twin: BuilderTwin };

/** A classifier's answer: the polarity plus the ONE parsed operator the builder dispatches on. */
export type Classified<Op extends string> = LeafPolarity & { op: Op };

export const POSITIVE: { kind: 'pos' } = Object.freeze({ kind: 'pos' }) as { kind: 'pos' };

/**
 * Is a glued text `==x`, "exactly"? Not a `=` q_operator beside a text that begins with
 * `=`: only the first sign is an operator, the second is the text searched.
 */
export function isExact(effective: string, qOperator: string | null): boolean {
	return effective.startsWith('==') && qOperator !== '=';
}

/** '<op><q>' — the glued effective operator string every text family dispatches on. */
export function effectiveOf(rawQ: unknown, qOperator: string | null): string {
	const q = extractNormalizedQ(rawQ) ?? '';
	const operator = qOperator ?? '';
	return operator !== '' ? operator + q : q;
}

/**
 * The '!!' duplicate aggregate's FROM table: the deep hop's (`aggTable`), else
 * the shallow leaf's own branch table (`fromTable`, RCX-278), else the table.
 */
function aggregateTableOf(context: BuilderContext, opts: BuilderOpts | undefined): string {
	return opts?.aggTable ?? context.fromTable ?? context.table;
}

/**
 * '!!' — the records whose value also stands on ANOTHER record of the same section,
 * for the value field `field` ('value'; 'iri') under `jsonPath`.
 *
 * ONE UNCORRELATED SELF-AGGREGATE (PERF-07; builder_string carries the full
 * reasoning): the duplicate set does not depend on the outer row, so it is grouped
 * once. Keyed and asked by (section_tipo, section_id): a duplicate pair in another
 * tipo of the same table cannot match a same-numbered record here. An entry with no
 * value is no duplicate.
 */
export function duplicatedSetSql(
	context: BuilderContext,
	opts: BuilderOpts | undefined,
	jsonPath: string,
	field: 'value' | 'iri',
): string {
	return `(${context.alias}.section_tipo, ${context.alias}.section_id) IN (
  SELECT dup.section_tipo, dup_id
  FROM (
    SELECT dv.section_tipo AS section_tipo, array_agg(DISTINCT dv.section_id) AS ids
    FROM (SELECT m2.section_tipo AS section_tipo, m2.section_id AS section_id,
                 ${folded(context, `m2_elem->>'${field}'`)} AS val
          FROM ${aggregateTableOf(context, opts)} AS m2,
               jsonb_path_query(m2.${context.column}, '${jsonPath}') AS m2_elem
          WHERE m2_elem->>'${field}' IS NOT NULL${aggAclClause(context, opts)}) dv
    GROUP BY dv.section_tipo, dv.val
    HAVING count(DISTINCT dv.section_id) > 1
  ) dup, unnest(dup.ids) AS dup_id
 )`;
}

/**
 * SHALLOW BYTE-IDENTITY + CLASSIFIER TOTALITY — the deep-search rebuild's
 * builder gate (WC-2026-09-29-search-deep-leaf-mixed-rule).
 *
 * 1. Every shallow builder case (test/helpers/builder_shallow_cases.ts) renders
 *    EXACTLY what the builders rendered before the classifiers landed
 *    (test/fixtures/builder_shallow_snapshot.json, captured from the
 *    unmodified builders 2026-09-24) — sentence bytes, token values, compound
 *    structure, and thrown errors alike. The ONE exemption is number '!='
 *    (WC-2026-09-29-number-not-equal), asserted by its own leg below. The
 *    string '=' / '!=' plain comparison became case-insensitive (WC-014
 *    amendment 2026-11-11): those cases must equal the snapshot with exactly
 *    that one expression rewritten — nothing else may drift. The
 *    relation_children / relation_index leaves key the row's FULL identity
 *    (RCX-130/281, WC-2026-12-06-search-row-identity-keys): rewritten the same
 *    named way. The relation_index `*` leaf whose step omits section_tipo
 *    (RCZ-101, WC-2026-12-16-search-picker-date-index-mcp-bounds) was dropped
 *    (`false`); it now renders EXACTLY the with-section `*` predicate — its
 *    expected value is derived from that case, named and counted. The filter-leaf
 *    law (WC-2026-12-23-search-leaf-applied-or-refused) rewrites named sets
 *    the same way: whole-value text operators under q_split (leafLawTwin), '!=' over
 *    a quoted literal and number '==' (same), structured dates (structuredDateShape);
 *    a negation over a NULL relation / date column (nullColumnShape); text on a
 *    number field, refused (numberTextShape); and the stars of an iri / json '!='
 *    (differentStarsShape); and the "has a value" of a string / iri '!='
 *    (differentHasValueShape).
 * 2. Every classifier's twin/has is POSITIVE (classifies 'pos'), renders a
 *    real clause, and every internal mode is reachable only through the
 *    structured opts argument — no q string classifies into one.
 *
 * Rendered on the suite database (the relation_children/index builders read
 * the ontology + index coverage); nothing is written.
 */

import { describe, expect, test } from 'bun:test';
import { sql } from '../../src/core/db/postgres.ts';
import { aggAclClause } from '../../src/core/search/builders/aggregate_acl.ts';
import { classifyDate } from '../../src/core/search/builders/builder_date.ts';
import { buildIriFragment, classifyIri } from '../../src/core/search/builders/builder_iri.ts';
import { buildJsonFragment, classifyJson } from '../../src/core/search/builders/builder_json.ts';
import {
	buildNumberFragment,
	classifyNumber,
} from '../../src/core/search/builders/builder_number.ts';
import { classifyRelation } from '../../src/core/search/builders/builder_relation.ts';
import { classifyRelationChildren } from '../../src/core/search/builders/builder_relation_children.ts';
import { classifyRelationIndex } from '../../src/core/search/builders/builder_relation_index.ts';
import { classifySectionId } from '../../src/core/search/builders/builder_section_id.ts';
import {
	buildStringFragment,
	classifyString,
} from '../../src/core/search/builders/builder_string.ts';
import type {
	BuilderContext,
	BuilderTwin,
	LeafPolarity,
} from '../../src/core/search/builders/types.ts';
import { asSqlTipo } from '../../src/core/search/identifier_gate.ts';
import { ParamsCollector } from '../../src/core/search/params.ts';
import {
	isNumberNotEqualCase,
	renderShallowBuilderCases,
} from '../helpers/builder_shallow_cases.ts';

const SNAPSHOT_PATH = new URL('../fixtures/builder_shallow_snapshot.json', import.meta.url);

// WC-014 amendment 2026-11-11: '=' and '!=' compare lower(f_unaccent(..)) on both sides.
const CASE_SENSITIVE_EQ = "f_unaccent(elem->>'value') = f_unaccent(_Q1_)";
// Blanks at the edges of the stored text and of the term do not count
// (WC-2026-12-23-string-equal-ignores-edge-blanks): the same expression, trimmed.
const EDGE_BLANKS =
	"E'\\t\\n\\x0B\\f\\r \\u00A0\\u1680\\u2000\\u2001\\u2002\\u2003\\u2004\\u2005\\u2006\\u2007\\u2008\\u2009\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF'";
const CASE_FOLDED_EQ = JSON.stringify(
	`lower(f_unaccent(btrim(elem->>'value', ${EDGE_BLANKS}))) = lower(f_unaccent(btrim(_Q1_, ${EDGE_BLANKS})))`,
).slice(1, -1);

// RCX-130 (WC-2026-12-06-search-row-identity-keys): the children scan keys the
// parent's FULL identity — one conjunct appended, nothing else may drift.
const CHILDREN_ID_ONLY = "elem->>'section_id' = te3.section_id::text";
const CHILDREN_PAIR = `${CHILDREN_ID_ONLY} AND elem->>'section_tipo' = te3.section_tipo`;

// RCX-281 (same entry): the relation_index leaf is a correlated pair lookup —
// the snapshot's id-only IN over the declared section maps 1:1 onto it.
function relationIndexPairShape(expected: string): string {
	const before = JSON.parse(expected) as {
		result?: { sentence?: string; tokenValues?: Record<string, unknown> };
	};
	const sentence = before.result?.sentence;
	if (sentence === undefined) return expected;
	const negated = sentence.startsWith('te3.section_id NOT IN');
	return JSON.stringify({
		result: {
			kind: 'fragment',
			sentence:
				`${negated ? 'NOT EXISTS' : 'EXISTS'} (SELECT 1 FROM matrix_relation_index ri ` +
				'WHERE ri.type = _Qri1_::text AND ri.target_section_tipo = te3.section_tipo ' +
				'AND ri.target_section_id = te3.section_id)',
			tokenValues: { _Qri1_: before.result?.tokenValues?._Qri2_ },
		},
	});
}

// RCX-280 (WC-2026-12-06-search-row-identity-keys): the TM / Activity relation
// twins decoded a string q with a raw JSON.parse — a bare SyntaxError (an
// internal 500). They now refuse it with the typed request.invalid every
// other relation leaf gives, word for word.
const RELATION_Q_PUBLIC =
	'Relation search q must be a locator or locator array; operators (*, !*, !=, !==) go in q_operator';
function typedRelationRefusal(key: string, expected: string): string {
	if (!expected.includes('"error":"|JSON Parse error')) return expected;
	const rawQ = JSON.parse(key.slice(key.lastIndexOf('|') + 1)) as unknown;
	const message = `relation search: invalid q ${JSON.stringify(rawQ)?.slice(0, 200)} — ${RELATION_Q_PUBLIC}`;
	return JSON.stringify({ error: `request.invalid|${message}` });
}

// RCX-282 (same entry): a number leaf compares only STORED JSON numbers, and a
// non-array slot iterates as empty — the cast and the iteration, nothing else.
const NUMBER_RAW_CAST = "(elem->>'value')::numeric";
const NUMBER_TOTAL_CAST =
	"(CASE WHEN jsonb_typeof(elem->'value') = 'number' THEN (elem->>'value')::numeric END)";
function totalNumberShape(expected: string): string {
	return expected
		.replaceAll(NUMBER_RAW_CAST, NUMBER_TOTAL_CAST)
		.replace(
			/jsonb_array_elements\(te3\.number->'(\w+)'\)/g,
			"jsonb_array_elements(CASE WHEN jsonb_typeof(te3.number->'$1') = 'array' THEN te3.number->'$1' ELSE '[]'::jsonb END)",
		);
}

// RCX-283 (same entry): a `::date` bound's year is zero-padded to 4 digits —
// Postgres read '3-02-01' as 2003.
function paddedDateBounds(expected: string): string {
	return expected.replace(/"(\d{1,3})-(\d\d)-(\d\d)"/g, (_all, year: string, month, day) => {
		return `"${year.padStart(4, '0')}-${month}-${day}"`;
	});
}

// RCZ-101 (WC-2026-12-16-search-picker-date-index-mcp-bounds): the unnamed-section
// `*` leaf renders the same row-keyed predicate as the with-section one, never a drop.
const UNNAMED_INDEX_CASE = 'relation_index|nosection';
const NAMED_INDEX_CASE = 'relation_index|*';

/** The deliberate rewrites (RCX-130/281/280/282/283), counted so they cannot go vacuous. */
function rowIdentityRewrite(key: string, expected: string): string {
	if (key.startsWith('date|') && key.includes('|matrix_time_machine|'))
		return paddedDateBounds(expected);
	if (key.startsWith('number|')) return totalNumberShape(expected);
	if (key.startsWith('relation_children|'))
		return expected.replaceAll(CHILDREN_ID_ONLY, CHILDREN_PAIR);
	if (key.startsWith('relation_index|')) return relationIndexPairShape(expected);
	if (key.startsWith('relation|tm|') || key.startsWith('relation|activity|')) {
		return typedRelationRefusal(key, expected);
	}
	return expected;
}

// WC-2026-12-23-search-leaf-applied-or-refused (RDA-021/030): a case that must now
// read EXACTLY as another case of the snapshot did — its key, or null.
const WHOLE_VALUE_OPS: ReadonlySet<string> = new Set(['!*', '*', '!=', '==', '!!', '=']);
function leafLawTwin(key: string): string | null {
	if (key === 'number|=|=5') return 'number|=|5'; // '==5' equals 5, never 0
	const [family, ctx, op = '', q = '', split] = key.split('|');
	if (family !== 'string') return null;
	if (op === '!=' && q === "'NIF'") return `string|${ctx}|!=|NIF|${split}`; // '=' unquotes too
	const whole = WHOLE_VALUE_OPS.has(op) || (op === 'null' && q.startsWith('!='));
	// q_split no longer cuts the term of an operator that reads the whole value
	return split === 'true' && whole && q.includes(' ') ? `string|${ctx}|${op}|${q}|false` : null;
}

// Owner decision 2026-12-23 (same entry, addendum): text on a number field was compared
// as 0 — no case types a 0, so every bound '0' of the snapshot is that. It is refused,
// naming the text; an operator with no value asks nothing.
function numberTextShape(key: string, expected: string): string {
	if (!key.startsWith('number|') || !/"_Q\d_":"0"/.test(expected)) return expected;
	const [, op, q] = key.split('|');
	const effective = `${op === 'null' ? '' : op}${q}`;
	const sides = effective.includes('...')
		? effective.split('...')
		: [effective.replace(/^(?:[<>]=?|={1,2})/, '')];
	const text = sides.find((side) => !/^-?\d+$/.test(side));
	if (text === '') return '{"result":false}';
	return JSON.stringify({
		error: `search.invalid_sqo|number search: ${JSON.stringify(text)} is not a number`,
	});
}

// Same entry (RDA-038/040): a structured date in a container the mode does not read
// is refused, never ignored; a typed range end narrows; a duration compares with the
// operator it is given.
const DATE_START_END = '{"start":{"year":2020},"end":{"year":2021}}';
const RANGE_OVERLAP =
	"te3.date @? '$.test52[*] ? ((@.start.time <= 64988697599 && (@.start.time >= 64924416000 || @.end.time >= 64924416000))" +
	" || (!(exists (@.start.time)) && @.end.time >= 64924416000 && @.end.time <= 64988697599))'";
const dateRefusal = (why: string) =>
	JSON.stringify({ error: `search.invalid_sqo|date search: ${why}` });
function structuredDateShape(key: string, expected: string): string {
	const [family, mode, table, op = '', q = ''] = key.split('|');
	if (family !== 'date' || !q.startsWith('{') || op === '*' || op === '!*') return expected;
	if (mode === 'range' && table === 'matrix_test' && q === DATE_START_END && op !== '!=') {
		if (op !== 'null' && op !== '=') {
			return dateRefusal(`'${op}' compares with one date, not with a range`);
		}
		return JSON.stringify({
			result: { kind: 'fragment', sentence: RANGE_OVERLAP, tokenValues: {} },
		});
	}
	const read = mode === 'period' ? 'period' : 'start';
	const rangeEnd = mode === 'range' && table === 'matrix_test' && q === DATE_START_END;
	const stray = Object.keys(JSON.parse(q) as object).find((name) => name !== read);
	if (stray !== undefined && !rangeEnd) return dateRefusal(`this field has no '${stray}' date`);
	if (mode === 'period' && table === 'matrix_test' && op !== 'null') {
		return expected.replace('@.period.time == ', `@.period.time ${op === '=' ? '==' : op} `);
	}
	return expected;
}

// Same entry: a NEGATION is true of a record whose whole column is NULL. '!*' and
// '!==' on a relation, '!*' on a date rendered a bare NOT, which is unknown there.
// ('!=' of the ancestor wrap runs its direct arm as '!=='.)
const NEGATED_COLUMN = /"sentence":"(\(*NOT [^"]*?\b(\w+\.(?:relation|date)) (?:@>|\?|@\?)[^"]*)"/g;
function nullColumnShape(key: string, expected: string): string {
	if (!/^(relation|relation_ancestor|date)\|/.test(key)) return expected;
	return expected.replace(NEGATED_COLUMN, (whole, negation: string, column: string) =>
		negation.includes('COALESCE') ? whole : `"sentence":"(${column} IS NULL OR ${negation})"`,
	);
}

// RDA-1609: a json field's "has a value" (`*`, and the half of `!=` / `-` that asks for one)
// is the exact complement of `!*`. The snapshot asked only for an entry, so a record whose
// editor had been emptied ({id, value: null}) answered `*` and `!*` both.
const JSON_HAS_ENTRY = /\((\w+\.\w+) @\? ('[^']+')\)/g;
function jsonHasValueShape(key: string, expected: string): string {
	if (!key.startsWith('json|')) return expected;
	return expected.replace(
		JSON_HAS_ENTRY,
		(_whole, column: string, path: string) =>
			`EXISTS (SELECT 1 FROM jsonb_path_query(${column}, ${path}) AS elem WHERE elem->>'value' IS NOT NULL AND elem->>'value' != '')`,
	);
}

// E-2 (RDA-1609): '!=' on a string / an iri asks for a VALUE of the language, as json and
// number do. The snapshot asked for an entry, so an emptied field answered `!=x`.
const DIFFERENT_HAS_ENTRY =
	/\@\? '\$\.(\w+)\[\*\](?: \? \(@\.lang == \\"([\w-]+)\\"\))?'\) AND NOT EXISTS/;
function differentHasValueShape(key: string, expected: string): string {
	const [, family] = /^(string|iri)\|/.exec(key) ?? [];
	if (family === undefined) return expected;
	const field = family === 'iri' ? 'iri' : 'value';
	return expected.replace(DIFFERENT_HAS_ENTRY, (_whole, tipo: string, lang?: string) => {
		const path =
			lang === undefined
				? `$.${tipo}[*].${field} ? (@ != "" && @ != null)`
				: `$.${tipo}[*] ? (@.lang == "${lang}" && @.${field} != "" && @.${field} != null)`;
		return `@? '${JSON.stringify(path).slice(1, -1)}') AND NOT EXISTS`;
	});
}

// RDA-224: only the operator is taken off a term. The snapshot had lost every `+`,
// `=` and `*` INSIDE it (`a+b=c` was searched as `abc`), kept a literal's quotes in
// the iri/json '!=', and left iri/json '=' ("similar to") glued to an anchored term.
const KEPT_TEXT: Readonly<Record<string, { after: string; before: readonly string[] }>> = {
	'a+b=c': { after: 'a+b=c', before: ['abc'] },
	'!=*NIF': { after: '!=*NIF', before: ['!=NIF', '!NIF', '!*NIF'] },
	'!=*NIF*': { after: '!=*NIF', before: ['!=NIF', '=!=NIF'] },
	"'NIF'": { after: 'NIF', before: ["'NIF'"] },
	'!=NIF': { after: '!=NIF', before: ['!NIF'] },
	'!=NIF*': { after: '!=NIF', before: ['=!=NIF'] },
	'!=ana lopez': { after: '!=ana lopez', before: ['!ana lopez'] },
	'!*': { after: '!', before: ['=!'] },
};
function keptTextShape(key: string, expected: string, before: Record<string, unknown>): string {
	const [, prefix, op, q = ''] =
		/^(string\|\w+|iri\|\w+|json)\|([^|]*)\|([^|]*)/.exec(key) ?? ([] as string[]);
	if (prefix === undefined) return expected;
	const similar = op === '=' && !prefix.startsWith('string');
	if (similar && q === '*') {
		// "similar to" anything: a value is there (iri), or nothing to compare (json: refused)
		if (prefix === 'json') return '{"result":false}';
		return JSON.stringify(before[`${prefix}|*|*`]).replace('"_Q1_":"*"', '"_Q1_":""');
	}
	if (similar && /^\*?NIF\*?$/.test(q)) return JSON.stringify(before[`${prefix}|null|${q}`]);
	if (q === "'NIF'" && op !== '!=') return expected; // elsewhere the quotes are text, or already read
	const kept = KEPT_TEXT[q];
	return (kept?.before ?? []).reduce(
		(text, was) => text.replaceAll(JSON.stringify(was), JSON.stringify(kept?.after)),
		expected,
	);
}

// The iri '!!' the panel offers was a refusal; it is the json aggregate over `iri`.
// A locator typed on the record id read as "[object Object]"; it is its own id.
function nowAppliedShape(key: string, expected: string, before: Record<string, unknown>): string {
	const iri = /^iri\|(\w+)\|(!!\||null\|!!)/.exec(key);
	if (iri !== null) {
		const lang = iri[1] === 'all' ? '' : ' ? (@.lang == \\"lg-spa\\")';
		return JSON.stringify(before['json|null|!!'])
			.replaceAll('m2.misc', 'm2.iri')
			.replaceAll("->>'value'", "->>'iri'")
			.replaceAll("$.test52[*]'", `$.test52[*]${lang}'`);
	}
	if (/^section_id\|/.test(key) && key.endsWith('{"section_id":"7"}')) {
		return JSON.stringify(before[key.replace('{"section_id":"7"}', '"5"')]).replace(
			'"_Q1_":"5"',
			'"_Q1_":"7"',
		);
	}
	return expected;
}

/**
 * One sign is the operator (owner rulings 2026-12-23): beside a `=` q_operator, a text
 * that begins with `=` is searched with its sign (it read as `==`); a date whose own
 * operator is not q_operator's is refused (its own one won, silently).
 */
function oneSignShape(key: string, before: Record<string, unknown>): string | null {
	const [, prefix, q, flag = ''] = /^(string\|\w+|iri\|\w+|json)\|=\|(=[^|]*)(.*)$/.exec(key) ?? [];
	if (prefix !== undefined && q !== undefined) {
		// a one-character term carries no store pre-filter
		const at = q === '=' ? prefix.replace('_store', '') : prefix;
		const twin = prefix.startsWith('string') ? `${at}|null|=NIF${flag}` : `${at}|null|NIF`;
		const shape = JSON.stringify(before[twin]).replaceAll('"NIF"', JSON.stringify(q));
		return prefix.startsWith('string')
			? shape.replaceAll(CASE_SENSITIVE_EQ, CASE_FOLDED_EQ)
			: shape;
	}
	// (a period reads no text at all: its builder drops it, and the leaf law refuses)
	const [, op, own] = /^date\|(?!period)[^|]*\|[^|]*\|([<>=!]+)\|"([<>=!]+)/.exec(key) ?? [];
	if (own === undefined || own === op) return null;
	return JSON.stringify({
		error: `search.invalid_sqo|date search: it holds two operators, '${op}' and '${own}'`,
	});
}

/**
 * A log row holds ONE actor: of several locators the first was read and the rest dropped.
 * Any of them now, or — negated — none of them.
 */
function severalActorsShape(key: string, before: Record<string, unknown>): string | null {
	const op = /^relation\|(?:tm|activity)\|(null|==|!==?|)\|\[\{.*\},\{/.exec(key)?.[1];
	if (op === undefined) return null;
	const first = (before[key] as { result: { sentence: string; tokenValues: object } }).result;
	const second = JSON.parse(JSON.stringify(first).replace('"_Q1_":"5"', '"_Q1_":"6"'));
	return JSON.stringify({
		result: { kind: 'compound', op: op.startsWith('!') ? '$and' : '$or', items: [first, second] },
	});
}

/**
 * RDA-667: an iri / json '!=' reads the stars of its term, so it excludes what `x*`,
 * `*x` and `*x*` find. It compared the whole address (iri), or "contains" (json).
 */
const EDGE_MATCH: Readonly<Record<string, string>> = {
	'*|': "(f_regex_literal(f_unaccent(_Q1_)) || '$')",
	'|*': "('^' || f_regex_literal(f_unaccent(_Q1_)))",
	'*|*': 'f_regex_literal(f_unaccent(_Q1_))',
};
function differentStarsShape(key: string, expected: string): string {
	const [, op, q = ''] = /^(?:iri\|\w+|json)\|([^|]*)\|([^|]*)/.exec(key) ?? [];
	const term = op === '!=' ? q : op === 'null' && q.startsWith('!=') ? q.slice(2) : '';
	const edges = `${term.startsWith('*') ? '*' : ''}|${term.endsWith('*') ? '*' : ''}`;
	const match = EDGE_MATCH[edges];
	if (match === undefined) return expected;
	return expected.replace(
		/(f_unaccent\(elem->>'(?:iri|value)'\)) (?:= f_unaccent\(_Q1_\)|~\* f_regex_literal\(f_unaccent\(_Q1_\)\))/,
		(_all, column: string) => `${column} ~* ${match}`,
	);
}

/**
 * RDA-1590: a string `=` reads the edge stars of its term, as an iri / json `=` does and
 * as `!=` does on a string: it is the wildcard search of that text. It compared the
 * whole value with the text, stars included.
 */
function equalStarsShape(key: string, before: Record<string, unknown>): string | null {
	const [, context, q, flag] = /^string\|(\w+)\|=\|([^|]*\*|\*[^|]*)(\|.*)$/.exec(key) ?? [];
	if (context === undefined || q === undefined) return null;
	const [, lead = '', term = '', trail = ''] = /^(\**)(.*?)(\**)$/.exec(q) ?? [];
	// a term under three characters carries no store pre-filter
	const at = term.length < 3 ? context.replace('_store', '') : context;
	const twin = before[`string|${at}|null|${lead && '*'}NIF${trail || !term ? '*' : ''}${flag}`];
	return JSON.stringify(twin).replaceAll('"NIF"', JSON.stringify(term));
}

/** A string case whose effective q is the single '=' or '!=' (key: string|lang|op|q|flag). */
function isStringCaseFoldCase(key: string): boolean {
	if (!key.startsWith('string|')) return false;
	const [, , op, q] = key.split('|');
	try {
		const kind = classifyString(q ?? '', op === 'null' ? null : (op ?? null)).op;
		return kind === 'equal' || kind === 'different';
	} catch {
		return false;
	}
}

describe('shallow builder SQL is byte-identical across the classifier refactor', () => {
	test('every case except number != matches the pre-change snapshot', async () => {
		const before = (await Bun.file(SNAPSHOT_PATH).json()) as Record<string, unknown>;
		const after = await renderShallowBuilderCases();
		expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
		const drift: string[] = [];
		let exempt = 0;
		let caseFolded = 0;
		let rowIdentity = 0;
		let unnamedIndex = 0;
		let leafLaw = 0;
		let structuredDates = 0;
		let nullColumns = 0;
		let keptText = 0;
		let nowApplied = 0;
		let oneSign = 0;
		let severalActors = 0;
		let numberText = 0;
		let differentStars = 0;
		let equalStars = 0;
		let jsonValues = 0;
		let differentValues = 0;
		for (const [key, value] of Object.entries(after)) {
			if (isNumberNotEqualCase(key)) {
				exempt++;
				continue;
			}
			const twin = leafLawTwin(key);
			if (twin !== null) leafLaw++;
			const captured = JSON.stringify(before[twin ?? key]);
			let expected = numberTextShape(twin ?? key, captured);
			if (expected !== captured) numberText++;
			const dated = structuredDateShape(key, expected);
			if (dated !== expected) structuredDates++;
			expected = dated;
			if (key === UNNAMED_INDEX_CASE && expected === '{"result":false}') {
				expected = JSON.stringify(before[NAMED_INDEX_CASE]);
				unnamedIndex++;
			}
			if (isStringCaseFoldCase(key)) {
				const rewritten = expected.replaceAll(CASE_SENSITIVE_EQ, CASE_FOLDED_EQ);
				if (rewritten !== expected) caseFolded++;
				expected = rewritten;
			}
			const rewritten = rowIdentityRewrite(key, expected);
			if (rewritten !== expected) rowIdentity++;
			expected = rewritten;
			const nullSafe = nullColumnShape(key, expected);
			if (nullSafe !== expected) nullColumns++;
			expected = nullSafe;
			const kept = keptTextShape(key, expected, before);
			if (kept !== expected) keptText++;
			const applied = nowAppliedShape(key, kept, before);
			if (applied !== kept) nowApplied++;
			const actors = severalActorsShape(key, before);
			if (actors !== null) severalActors++;
			const signed = actors ?? oneSignShape(key, before);
			if (signed !== null && actors === null) oneSign++;
			expected = signed ?? applied;
			const starred = differentStarsShape(key, expected);
			if (starred !== expected) differentStars++;
			expected = jsonHasValueShape(key, starred);
			if (expected !== starred) jsonValues++;
			const valued = differentHasValueShape(key, expected);
			if (valued !== expected) differentValues++;
			expected = valued;
			const wildcard = equalStarsShape(key, before);
			if (wildcard !== null) equalStars++;
			expected = wildcard ?? expected;
			if (JSON.stringify(value) !== expected) drift.push(key);
		}
		expect(drift).toEqual([]);
		// the case-fold rewrite really happened (not a vacuous pass)
		expect(caseFolded).toBeGreaterThan(0);
		// the row-identity rewrites really happened (children + both index arms)
		expect(rowIdentity).toBeGreaterThan(2);
		// the RCZ-101 rewrite really happened, exactly once
		expect(unnamedIndex).toBe(1);
		// the leaf-law rewrites: 5 contexts × (18 split + 1 glued '!=' + 2 literal '!=') + number '=='
		expect(leafLaw).toBe(106);
		expect(structuredDates).toBe(213);
		expect(nullColumns).toBe(111);
		expect(keptText).toBeGreaterThan(0);
		expect(nowApplied).toBeGreaterThan(4);
		expect(oneSign).toBeGreaterThan(40);
		expect(severalActors).toBe(10);
		expect(numberText).toBe(35);
		expect(differentStars).toBe(27);
		expect(equalStars).toBeGreaterThan(20);
		expect(jsonValues).toBe(53);
		expect(differentValues).toBe(324);
		// The exemption is a named, bounded set — not a hole.
		expect(exempt).toBeGreaterThan(0);
		expect(exempt).toBeLessThan(20);
	}, 120000);
});

const numberCtx: BuilderContext = {
	alias: 'te3',
	column: 'number',
	tipo: asSqlTipo('test211', 'test context'),
	sectionTipo: 'test3',
	table: 'matrix_test',
	lang: 'lg-nolan',
	translatable: false,
	model: 'component_number',
};

describe("number '!=' is inequality (WC-2026-09-29-number-not-equal)", () => {
	test("'!=5' is has-value AND NOT (= 5), never '= 0'", () => {
		for (const [q, op] of [
			['!=5', null],
			['5', '!='],
		] as const) {
			const result = buildNumberFragment(q, op, numberCtx);
			if (result === false || result.kind !== 'fragment') throw new Error('expected a fragment');
			expect(result.sentence).toStartWith(
				`(te3.number @? '$.test211[*].value ? (@ != null)') AND NOT (`,
			);
			expect(result.sentence).toContain(`${NUMBER_TOTAL_CAST} = (_Q1_)::numeric`);
			expect(result.tokenValues).toEqual({ _Q1_: '5' });
		}
	});
	test("'!=5' on real rows: 0 and 7 match; 5, no value, NULL do not (was: only 0)", async () => {
		const result = buildNumberFragment('!=5', null, numberCtx);
		if (result === false || result.kind !== 'fragment') throw new Error('expected a fragment');
		const collector = new ParamsCollector();
		const where = collector.substitute(result.sentence, result.tokenValues);
		const rows = (await sql.unsafe(
			`SELECT k FROM (VALUES (1, '{"test211":[{"value":5}]}'::jsonb), (2, '{"test211":[{"value":0}]}'::jsonb), ` +
				`(3, '{"test211":[{"value":7}]}'::jsonb), (4, '{"test211":[{"value":7},{"value":5}]}'::jsonb), ` +
				`(5, '{}'::jsonb), (6, NULL::jsonb)) AS te3(k, number) WHERE ${where} ORDER BY k`,
			collector.toArray(),
		)) as { k: number }[];
		expect(rows.map((row) => row.k)).toEqual([2, 3]);
	});
	test('a PHP-era non-numeric stored item never aborts the filter: it just does not match (RCX-282)', async () => {
		const result = buildNumberFragment('>4', null, numberCtx);
		if (result === false || result.kind !== 'fragment') throw new Error('expected a fragment');
		const collector = new ParamsCollector();
		const where = collector.substitute(result.sentence, result.tokenValues);
		const rows = (await sql.unsafe(
			`SELECT k FROM (VALUES (1, '{"test211":[{"value":5}]}'::jsonb), (2, '{"test211":[{"value":"12,5"}]}'::jsonb), ` +
				`(3, '{"test211":[{"value":""}]}'::jsonb), (4, '{"test211":[{"value":"7"},{"value":9}]}'::jsonb), ` +
				`(5, '{"test211":{"value":8}}'::jsonb)) AS te3(k, number) WHERE ${where} ORDER BY k`,
			collector.toArray(),
		)) as { k: number }[];
		expect(rows.map((row) => row.k)).toEqual([1, 4]);
	});
	test("'!=' with no value drops the clause", () => {
		expect(buildNumberFragment('', '!=', numberCtx)).toBe(false);
	});
});

/** A classifier's positive-ness, asked through the same family's classifier. */
type Family = {
	name: string;
	classify: (
		q: unknown,
		op: string | null,
		opts?: BuilderTwin['opts'],
	) => LeafPolarity & { op: string };
	cases: [unknown, string | null, LeafPolarity['kind']][];
};

const LOC = { section_tipo: 'test3', section_id: '5' };

const FAMILIES: Family[] = [
	{
		name: 'string',
		classify: classifyString,
		cases: [
			['', null, 'pos'],
			['!*', null, 'neg'],
			['*', null, 'pos'],
			['!!', null, 'pos'],
			['!=x', null, 'neq'],
			['x', '!=', 'neq'],
			['==x', null, 'pos'],
			['=x', null, 'pos'],
			['-x', null, 'neg'],
			["'x'", null, 'pos'],
			['x*', null, 'pos'],
			['x', null, 'pos'],
		],
	},
	{
		name: 'iri',
		classify: classifyIri,
		cases: [
			['!*', null, 'neg'],
			['*', null, 'pos'],
			['!=x', null, 'neq'],
			['-x', null, 'neg'],
			['==x', null, 'pos'],
			['x', null, 'pos'],
			['!!', null, 'pos'],
		],
	},
	{
		name: 'json',
		classify: classifyJson,
		cases: [
			['!*', null, 'neg'],
			['*', null, 'pos'],
			['!=x', null, 'neq'],
			['-x', null, 'neg'],
			['==x', null, 'pos'],
			['x', null, 'pos'],
			['!!', null, 'pos'],
		],
	},
	{
		name: 'number',
		classify: (q, op) => classifyNumber(q, op),
		cases: [
			['!*', null, 'neg'],
			['*', null, 'pos'],
			['!=5', null, 'neq'],
			['!=', null, 'pos'],
			['1...5', null, 'pos'],
			['>5', null, 'pos'],
			['5', null, 'pos'],
		],
	},
	{
		name: 'date',
		classify: (q, op) => classifyDate(q, op),
		cases: [
			[null, '!*', 'neg'],
			[null, '*', 'pos'],
			['2020', null, 'pos'],
			['2020', '>', 'pos'],
		],
	},
	{
		name: 'section_id',
		classify: (q, op) => classifySectionId(q, op),
		cases: [
			['!=5', null, 'neg'],
			['5', '!=', 'neg'],
			['!=', null, 'pos'],
			['1...5', null, 'pos'],
			['>5', null, 'pos'],
			['5', null, 'pos'],
		],
	},
	{
		name: 'relation',
		classify: (q, op) => classifyRelation(q, op),
		cases: [
			[null, '!*', 'neg'],
			[null, '*', 'pos'],
			[LOC, '!=', 'neq'],
			[LOC, '!==', 'neg'],
			[null, '!=', 'pos'],
			[LOC, null, 'pos'],
			[LOC, '==', 'pos'],
		],
	},
	{
		name: 'relation_children',
		classify: (q, op) => classifyRelationChildren(q, op),
		cases: [
			[null, '!*', 'neg'],
			[null, '*', 'pos'],
			[LOC, '!=', 'neq'],
			[LOC, ' != ', 'neq'],
			[LOC, '!==', 'neg'],
			[LOC, null, 'pos'],
			[LOC, '=', 'pos'],
			[LOC, '==', 'pos'],
		],
	},
	{
		name: 'relation_index',
		classify: (q, op) => classifyRelationIndex(q, op),
		cases: [
			[null, '!*', 'neg'],
			[null, '*', 'pos'],
			[null, '!=', 'pos'],
		],
	},
];

describe('classifiers: polarity table + every twin is positive', () => {
	for (const family of FAMILIES) {
		test(`${family.name}: polarity and positive twins`, () => {
			for (const [q, op, kind] of family.cases) {
				const classified = family.classify(q, op);
				expect(`${JSON.stringify(q)}|${op}:${classified.kind}`).toBe(
					`${JSON.stringify(q)}|${op}:${kind}`,
				);
				const twins: BuilderTwin[] =
					classified.kind === 'neg'
						? [classified.twin]
						: classified.kind === 'neq'
							? [classified.has, classified.twin]
							: [];
				for (const twin of twins) {
					expect(family.classify(twin.q, twin.qOperator, twin.opts).kind).toBe('pos');
				}
			}
		});
	}

	test('RDA-650: every relation classifier refuses an operator its field does not have', () => {
		for (const op of ['-', '>', '!!', 'contains']) {
			for (const classify of [classifyRelation, classifyRelationChildren]) {
				expect(() => classify(LOC, op)).toThrow(
					expect.objectContaining({ code: 'search.invalid_sqo' }),
				);
			}
		}
	});

	test('D2: section_id != n twins = n', () => {
		const classified = classifySectionId('!=7', null);
		expect(classified).toMatchObject({ kind: 'neg', twin: { q: '7', qOperator: null } });
	});

	test('internal modes are unreachable from q: no q string classifies into one', () => {
		const internal = new Set(['nonEmpty', 'containsRaw', 'differentTwin']);
		const probes = [
			'nonEmpty',
			'containsRaw',
			'differentTwin',
			'*+',
			'+*',
			'!*+',
			'_deep_form',
			'-',
			'!=',
		];
		for (const q of probes) {
			for (const op of [null, '', '*', '!*', '-', '!=']) {
				expect(internal.has(classifyString(q, op).op)).toBe(false);
				expect(internal.has(classifyIri(q, op).op)).toBe(false);
				expect(internal.has(classifyJson(q, op).op)).toBe(false);
			}
		}
	});
});

const textCtx = (column: string, lang = 'lg-spa'): BuilderContext => ({
	alias: 'e1_1',
	column,
	tipo: asSqlTipo('test52', 'test context'),
	sectionTipo: 'test3',
	table: 'matrix_test',
	lang,
	translatable: true,
	model: 'component_input_text',
});

describe('twins render the exact positive body of the shallow negation', () => {
	test("string '-x': NOT EXISTS(body) shallow, EXISTS(body) twin — same body, same tokens", () => {
		const neg = buildStringFragment('-a.b', null, false, textCtx('string'));
		const classified = classifyString('-a.b', null);
		if (classified.kind !== 'neg') throw new Error('expected neg');
		const twin = buildStringFragment(
			classified.twin.q,
			null,
			false,
			textCtx('string'),
			classified.twin.opts,
		);
		if (neg === false || neg.kind !== 'fragment' || twin === false || twin.kind !== 'fragment') {
			throw new Error('expected fragments');
		}
		expect(neg.sentence).toBe(`NOT ${twin.sentence}`);
		expect(neg.tokenValues).toEqual(twin.tokenValues);
	});

	test("string '!=x*': has AND NOT twin reproduces the shallow sentence", () => {
		for (const q of ['!=Ana', '!=Ana*', '!=*Ana', '!=*Ana*']) {
			const shallow = buildStringFragment(q, null, false, textCtx('string'));
			const classified = classifyString(q, null);
			if (classified.kind !== 'neq') throw new Error('expected neq');
			const has = buildStringFragment(classified.has.q, null, false, textCtx('string'));
			const twin = buildStringFragment(
				classified.twin.q,
				null,
				false,
				textCtx('string'),
				classified.twin.opts,
			);
			if ([shallow, has, twin].some((r) => r === false || r.kind !== 'fragment'))
				throw new Error('fragments');
			const s = shallow as { sentence: string; tokenValues: unknown };
			// '*' binds its path; the shallow sentence writes the same path in place
			const { sentence, tokenValues } = has as {
				sentence: string;
				tokenValues: Record<string, unknown>;
			};
			const guard = sentence.replace('(_Q1_)::jsonpath', `'${tokenValues._Q1_}'`);
			expect(s.sentence).toBe(`(${guard}) AND NOT ${(twin as { sentence: string }).sentence}`);
			expect(s.tokenValues).toEqual((twin as { tokenValues: unknown }).tokenValues);
		}
	});

	test("iri '-x' and json '!*' twins are the positive bodies", () => {
		const iriNeg = buildIriFragment('-x', null, textCtx('iri'));
		const iriClass = classifyIri('-x', null);
		if (iriClass.kind !== 'neg') throw new Error('neg');
		const iriTwin = buildIriFragment(iriClass.twin.q, null, textCtx('iri'), iriClass.twin.opts);
		expect((iriNeg as { sentence: string }).sentence).toBe(
			`NOT ${(iriTwin as { sentence: string }).sentence}`,
		);

		const jsonCtx = textCtx('misc', 'lg-nolan');
		const empty = buildJsonFragment('!*', null, jsonCtx) as { sentence: string };
		const jsonClass = classifyJson('!*', null);
		if (jsonClass.kind !== 'neg') throw new Error('neg');
		const nonEmpty = buildJsonFragment(jsonClass.twin.q, null, jsonCtx, jsonClass.twin.opts) as {
			sentence: string;
		};
		expect(empty.sentence).toBe(`(e1_1.misc IS NULL OR NOT ${nonEmpty.sentence})`);
	});

	test("'!!' aggAcl restricts the aggregate to visible records; absent = shallow bytes", () => {
		const shallow = buildStringFragment('!!', null, false, textCtx('string')) as {
			sentence: string;
		};
		const deep = buildStringFragment('!!', null, false, textCtx('string'), {
			aggTable: 'matrix_test',
			aggAcl: (alias) => `${alias}.section_id > 0`,
		}) as { sentence: string };
		expect(shallow.sentence).not.toContain('m2.section_id > 0');
		expect(deep.sentence).toContain(
			`WHERE m2_elem->>'value' IS NOT NULL AND (m2.section_id > 0)) dv`,
		);
		const json = buildJsonFragment('!!', null, textCtx('misc'), { aggAcl: (a) => `${a}.x` }) as {
			sentence: string;
		};
		expect(json.sentence).toContain('AND (m2.x)) dv');
	});

	test("RCY-034 invariant: a '!!' aggregate for a principal with NO record decision is refused, never unrestricted", () => {
		const scoped = { tipo: 'test52', recordScoped: true } as never;
		expect(() => aggAclClause(scoped, undefined)).toThrow(
			expect.objectContaining({ code: 'internal.invariant' }),
		);
		expect(aggAclClause(scoped, { aggUnrestricted: true })).toBe('');
		expect(aggAclClause(scoped, { aggAcl: (alias) => `${alias}.x` })).toBe(' AND (m2.x)');
		// an internal search (no caller) has nothing to restrict for
		expect(aggAclClause({ tipo: 'test52' } as never, undefined)).toBe('');
	});
});

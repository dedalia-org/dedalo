/**
 * INTERNAL WORDS STAY INTERNAL (clarity plan §3.4) — the closed list of words `provision init` must
 * never show an operator, and the one function that looks for them. Read by the censuses over
 * every item (tests/init_compare.test.ts), every pairing item (tests/init_pair.test.ts) and every
 * line a whole run prints as a summary or a refusal (tests/init_run.test.ts); its own gate is
 * tests/init_jargon_tripwire.test.ts.
 *
 * Measured 2026-11-28, one real install: `web.logs` answered `skip` → "skipping leaves required
 * items undone: web.logs, init.keep_ref". The operator knew neither id, nor what `skip` was.
 *
 * WHAT IS LOOKED AT: an item's title, facts, why, option labels and effects, its "no option is
 * recommended" sentence; and the summary / refusal lines of a run. NOT its `commands` (literal
 * shell, pasted as they are) and NOT a `--decide <id>=<option>` hint: that is the ONE place an
 * item id and an option's code belong, so it is removed before the text is judged.
 */
import { ITEM_ID_FAMILIES, ITEM_IDS } from '../../src/provision/init/compare';
import type { Item } from '../../src/provision/init/types';

/** The option codes (`--decide` values) that must never be used as words. */
const CODES = 'act|manual|skip|boolean|connect|relocate|mount|replace';

/**
 * Item ids that are ALSO a field of the declaration the operator writes in the draft, spelled the
 * same (`"web": {"nginx_map": …}`): the word is the operator's own, so it is not judged.
 */
const ALSO_A_DRAFT_FIELD: readonly string[] = ['web.nginx_map'];

const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The closed list. Each entry: what it is, and the pattern that finds it. */
export const JARGON: readonly { readonly what: string; readonly pattern: RegExp }[] = Object.freeze(
	[
		{ what: 'an internal action name (keep_ref)', pattern: /keep_ref/ },
		{ what: 'a plan step reference (B4, B5…)', pattern: /(?<![:\w])B[0-9](?![:\w])/ },
		{ what: 'a plan decision reference (decision A, decision B…)', pattern: /\bdecision [A-Z]\b/ },
		{ what: 'a spec or review tag ((S9), (Q1), §5…)', pattern: /\((?:S|Q)\d+\)|§/ },
		// `act`, `manual`, `skip`… as NOUNS: "answer manual", "skip keeps it", "option boolean: …", 'act'.
		{
			what: 'an option code used as a word after a verb (answer manual, type act…)',
			pattern: new RegExp(
				`\\b(?:answer(?:ed|ing|s)?|choose|chose|type|typing|typed) (?:${CODES})\\b`,
				'i',
			),
		},
		{
			what: 'an option code named as an option (option boolean, the skip option…)',
			pattern: new RegExp(`\\boptions? (?:${CODES})\\b|\\b(?:${CODES}) (?:option|answer)\\b`, 'i'),
		},
		{
			what: 'an option code as the subject of a sentence (skip keeps…, act lets…)',
			pattern: /\b(?:act|skip) (?:keeps|lets|leaves|means|does)\b/,
		},
		{ what: 'an option code in quotes', pattern: new RegExp(`['"\`](?:${CODES})['"\`]`) },
		{
			what: 'an option code heading a clause (skip: …, tcp: …)',
			pattern: new RegExp(`(?:^\\s*|[;(]\\s*)(?:${CODES}|socket|tcp):\\s`),
		},
		{
			what: "the synthesized unit name of the draft's work block, or `.service` on it",
			pattern: /\bdraft\.work\b/,
		},
		{
			what: 'a constant or field name of the program (INIT_BASE, needs_action, hostWide, operatorFile)',
			pattern: /\bINIT_BASE\b|\bneeds_action\b|\bhostWide\b|\boperatorFile\b/,
		},
		// An item id as a word: `web.modules checks it`, `(home.root)`, `answered (declaration.fpm)`.
		{
			what: 'an item id outside a --decide hint',
			pattern: new RegExp(
				`(?<![\\w./-])(?:${ITEM_IDS.filter((id) => !ALSO_A_DRAFT_FIELD.includes(id))
					.map(literal)
					.join('|')})(?![\\w-])`,
			),
		},
		{
			what: 'an item id of a per-file family outside a --decide hint',
			pattern: new RegExp(`(?:${ITEM_ID_FAMILIES.map(literal).join('|')})[0-9a-f]{8}`),
		},
	],
);

/** `--decide <id>=<option | <a | b>>` hints, the one place ids and codes belong. */
const DECIDE_HINT = /--decide\s+[a-z0-9_.-]+=(?:<[^>\n]*>|[a-z0-9_.-]+)?/g;

/** What of the closed list `text` holds (empty = none), each naming what was found. */
export function jargonIn(text: string): string[] {
	const judged = text.replace(DECIDE_HINT, '');
	return JARGON.filter((row) => row.pattern.test(judged)).map(
		(row) => `${row.what}: "${judged.match(row.pattern)?.[0]}" in «${text}»`,
	);
}

/** Everything of an item an operator reads as prose (the module header says what is left out). */
export function operatorStrings(item: Item): string[] {
	return [
		item.title,
		...item.facts,
		...(item.why === undefined ? [] : [item.why]),
		...(item.noRecommendation === undefined ? [] : [item.noRecommendation]),
		...(item.options ?? []).flatMap((option) => [option.label, option.effect]),
	];
}

/** The jargon of an item, each finding prefixed by the item it is in. */
export function itemJargon(item: Item): string[] {
	return operatorStrings(item)
		.flatMap(jargonIn)
		.map((found) => `${item.id}: ${found}`);
}

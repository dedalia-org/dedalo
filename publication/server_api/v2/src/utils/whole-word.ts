/**
 * A searched word found as the FULLTEXT index finds it (RDA-843): whole, whatever its case, and
 * whatever its accents — `malaga` meets `Málaga`, `mar` does not meet `Marta`, `guerr*` meets the
 * whole of `guerrilleros`. For the result previews; the fragment endpoints look for literal text.
 *
 * The text itself is never folded: the accents go into the PATTERN, so a hit's index and length
 * are those of the text and the excerpt's source map stays exact.
 */

import { MAX_TERM_LENGTH } from '../constants';
import { WORD_CHAR } from './fulltext-query';

/**
 * A mark that only decorates its letter (Latin, Greek, Cyrillic accents, Arabic and Hebrew points).
 * An Indic vowel sign is a \p{M} too, but it IS part of the spelling, so it is not here.
 */
const DIACRITIC = '(?=\\p{M})[\\p{Script=Inherited}\\p{Script=Hebrew}]';
const DIACRITICS = new RegExp(DIACRITIC, 'gu');

/** One character without its diacritics, in lower case; '' for a diacritic alone. */
function baseOf(character: string): string {
	return character.normalize('NFD').replace(DIACRITICS, '').normalize('NFC').toLowerCase();
}

/** The scripts whose accented letters have code points of their own: Latin to Greek Extended, then kana. */
const PRECOMPOSED_RANGES = [
	[0x00c0, 0x1fff],
	[0x3040, 0x30ff],
] as const;

/** base letter → its precomposed accented forms (`a` → `àáâ…`), built once. */
let accentedForms: ReadonlyMap<string, string> | null = null;

function buildAccentedForms(): Map<string, string> {
	const forms = new Map<string, string>();
	for (const [first, last] of PRECOMPOSED_RANGES) {
		for (let code = first; code <= last; code++) {
			const character = String.fromCharCode(code);
			const base = baseOf(character);
			if (base !== '' && base !== character.toLowerCase())
				forms.set(base, (forms.get(base) ?? '') + character);
		}
	}
	return forms;
}

/** A pattern for one character of the word: its letter, bare or accented in either normal form. */
function characterPattern(character: string): string {
	const base = baseOf(character);
	if (base === '') return '';
	accentedForms ??= buildAccentedForms();
	const forms = accentedForms.get(base);
	return `${forms === undefined ? base : `[${base}${forms}]`}(?:${DIACRITIC})*`;
}

/** Between the words of a phrase: blanks, punctuation. Bounded, as the rest of a `*` word: both are in the excerpt. */
const GAP = `[^\\p{L}\\p{M}\\p{N}_]{1,${MAX_TERM_LENGTH}}`;

/**
 * The pattern of `text`: a word, or the words of a phrase with one space between, as `booleanTerms`
 * gives them — so no character of it is a regex sign. `prefix`: `word*`, to the end of the word.
 */
export function wholeWordPattern(text: string, prefix: boolean): RegExp {
	// A word of accents alone has no letter to look for: it is looked for as it is, never as nothing.
	const words = text
		.split(' ')
		.map((word) => [...word.normalize('NFC')].map(characterPattern).join('') || word);
	const rest = prefix ? `${WORD_CHAR}{0,${MAX_TERM_LENGTH}}` : '';
	return new RegExp(`(?<!${WORD_CHAR})${words.join(GAP)}${rest}(?!${WORD_CHAR})`, 'giu');
}

/**
 * The unit words of a published period ("5 years 3 months") per publication language — read from the
 * UI label catalogs, the one place the engine keeps them (RDA-465: the parser kept its own table of
 * ten languages and wrote English into every other one, Valencian and Basque included).
 */

import { ownLabels } from '../../core/labels/catalog.ts';
import type { PeriodWords } from '../parsers/types.ts';

/** `langs` → their own words; a language whose catalog (or canonical twin) ships none has no entry. */
export async function periodWordsOf(
	langs: readonly string[],
): Promise<ReadonlyMap<string, PeriodWords>> {
	const words = new Map<string, PeriodWords>();
	for (const lang of langs) {
		const { years, months, days } = (await ownLabels(lang)) ?? {};
		if (years && months && days) words.set(lang, { years, months, days });
	}
	return words;
}

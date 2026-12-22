/**
 * THE STORED ITEMS OF A LITERAL SLOT, BY LANGUAGE AND EQUALITY KEY — what the
 * CSV import asks before an append: which stored items does this incoming entry
 * duplicate, and is this id free in that language?
 *
 * Both were one scan of the slot per incoming entry (G2-R7-tools-servers-1:
 * 40,000 re-imported translations = 3.2 billion comparisons on the serving
 * thread). Here a language's slice is keyed once and each answer is a map read;
 * the key is the merge's own (`literalKey`), so the index and the merge can never
 * disagree. A keyless item (literalKey null: an iri that is not a string, which
 * the import conform refuses) falls back to the merge's exact scan.
 */

import {
	type AppendItem,
	type LiteralEqualityFamily,
	literalDuplicateIds,
	literalKey,
} from './append_merge.ts';

/** The stored ids an entry duplicates: id → its rank in stored order. */
export type DuplicateIds = ReadonlyMap<string, number>;

interface LangSlice {
	items: AppendItem[];
	ids: Set<string>;
	byKey: Map<string, Map<string, number>>;
	/** A stored item has no exact key: this slice is answered by the exact scan. */
	inexact: boolean;
}

const isItem = (value: unknown): value is AppendItem =>
	value !== null && typeof value === 'object' && !Array.isArray(value);

const emptySlice = (): LangSlice => ({
	items: [],
	ids: new Set(),
	byKey: new Map(),
	inexact: false,
});

export class StoredLiteralIndex {
	readonly #slices = new Map<string, LangSlice>();

	constructor(
		stored: readonly unknown[],
		private readonly family: LiteralEqualityFamily,
	) {
		for (const item of stored) {
			if (isItem(item)) this.#add(item);
		}
	}

	#add(item: AppendItem): void {
		const lang = String(item.lang);
		const slice = this.#slices.get(lang) ?? emptySlice();
		this.#slices.set(lang, slice);
		slice.items.push(item);
		const key = literalKey(this.family, item);
		if (key === null) slice.inexact = true;
		const id = String(item.id ?? '');
		if (id === '') return;
		slice.ids.add(id);
		if (key !== null) addRanked(slice.byKey, key, id);
	}

	/** Does `lang` hold any stored item? */
	holdsLang(lang: string): boolean {
		return this.#slices.has(lang);
	}

	/** Does a stored item of `lang` carry `id`? */
	holdsId(lang: string, id: string): boolean {
		return this.#slices.get(lang)?.ids.has(id) === true;
	}

	/** The ids of the stored items of `lang` equal to `raw` (id-less ones left out). One object per key. */
	duplicatesOf(raw: unknown, lang: string): DuplicateIds {
		const slice = this.#slices.get(lang) ?? emptySlice();
		const key = isItem(raw) ? literalKey(this.family, raw) : null;
		if (key !== null && !slice.inexact) return slice.byKey.get(key) ?? new Map();
		return this.#scan(slice.items, raw, lang);
	}

	/** The merge's exact scan, for what has no exact key. */
	#scan(items: readonly AppendItem[], raw: unknown, lang: string): DuplicateIds {
		const ids = literalDuplicateIds(items, raw, this.family, lang).map(String);
		return new Map([...new Set(ids)].map((id, rank) => [id, rank]));
	}
}

function addRanked(byKey: Map<string, Map<string, number>>, key: string, id: string): void {
	const ranks = byKey.get(key) ?? new Map<string, number>();
	if (!ranks.has(id)) ranks.set(id, ranks.size);
	byKey.set(key, ranks);
}

/**
 * The ONE id the languages of a shared item agree on: a language that holds the
 * entry holds it under this id, one that does not has the id free. The first in
 * the stored order of the first holding language; undefined = they disagree.
 *
 * `agree` is asked per item and remembers its answer per combination of matches:
 * thousands of entries equal to the same thousands of stored items cost one walk,
 * of the SHORTEST match list.
 */
export class SharedIdAgreement {
	readonly #answers = new Map<string, string | undefined>();
	readonly #serials = new Map<DuplicateIds, number>();

	constructor(private readonly index: StoredLiteralIndex) {}

	agree(matches: ReadonlyMap<string, DuplicateIds>): string | undefined {
		const signature = [...matches].map(([lang, ids]) => `${lang}=${this.#serialOf(ids)}`).join('&');
		if (!this.#answers.has(signature)) this.#answers.set(signature, this.#walk(matches));
		return this.#answers.get(signature);
	}

	#serialOf(ids: DuplicateIds): number {
		if (ids.size === 0) return 0;
		const serial = this.#serials.get(ids) ?? this.#serials.size + 1;
		this.#serials.set(ids, serial);
		return serial;
	}

	#walk(matches: ReadonlyMap<string, DuplicateIds>): string | undefined {
		const holding = [...matches.values()].filter((ids) => ids.size > 0);
		const free = [...matches].filter(([, ids]) => ids.size === 0).map(([lang]) => lang);
		const first = holding[0];
		if (first === undefined) return undefined;
		const shared = (id: string): boolean =>
			holding.every((ids) => ids.has(id)) && !free.some((lang) => this.index.holdsId(lang, id));
		const shortest = holding.reduce((least, ids) => (ids.size < least.size ? ids : least));
		let agreed: string | undefined;
		let best = Number.POSITIVE_INFINITY;
		for (const id of shortest.keys()) {
			const rank = first.get(id) ?? best;
			if (rank < best && shared(id)) {
				agreed = id;
				best = rank;
			}
		}
		return agreed;
	}
}

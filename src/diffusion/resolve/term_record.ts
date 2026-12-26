/**
 * THE PUBLISHED TERM of a record, per publication language — what
 * `parser_locator::parents` prints for each node of a chain
 * (WC-2026-12-24-diffusion-term-parts).
 *
 * A term is the section_map `thesaurus.term` components of the record, ONE PART
 * PER COMPONENT, and three rules hold per part, never across parts:
 *
 * - THE LANGUAGE IS CHOSEN PER COMPONENT. A coin type is a number held without
 *   language plus a translated title: choosing one language for the whole term
 *   published "Cabeza femenina" for "04, Cabeza femenina".
 * - SEVERAL VALUES OF ONE COMPONENT join with ' | ' (the string-fragment law of
 *   core ts_object/term_resolver.ts); ', ' joins different components
 *   ("Surname, Name").
 * - A PART THAT IS A RELATION (a catalogue entry whose term is a link to a mint
 *   or a type) reads its targets' terms. It resolved to nothing before.
 *
 * Language order: requested → main → without language → project languages in
 * order → any. The first one holding text wins.
 *
 * PURE: every record read arrives through {@link TermRecordDeps}.
 */

/** What an untranslated component contributes: every value, or only the first. */
export type UntranslatedRule = 'all' | 'first';

/** The accepted `untranslated` option values of `parser_locator::parents`. */
export const UNTRANSLATED_RULES: ReadonlySet<unknown> = new Set<UntranslatedRule>(['all', 'first']);

/** One stored text item of a term component. */
interface TermItem {
	lang: string;
	value: string;
}

/** A record another one's term points to. */
export interface TermTarget {
	sectionTipo: string;
	sectionId: number | string;
}

/** One term component of a record, read. */
export type TermPart =
	| { kind: 'text'; items: TermItem[] }
	| { kind: 'targets'; targets: TermTarget[] }
	/** A component of another family, rendered by the core flat reader. */
	| { kind: 'rendered'; byLang: Readonly<Record<string, string>> };

/** A record's term: its text per language and the sections its links point to. */
export interface TermRecord {
	byLang: Record<string, string>;
	targetSections: string[];
}

export interface TermRecordDeps {
	langs: readonly string[];
	mainLang: string | null;
	untranslated: UntranslatedRule;
	/** The record's term parts in section_map order; null = it has no term. */
	partsOf: (target: TermTarget) => Promise<TermPart[] | null>;
	/** The DIFF-C frontier verdict for a record a term crosses into. */
	allowed: (target: TermTarget) => Promise<boolean>;
}

const NOLAN = 'lg-nolan';
/** Joins the values of ONE component. */
const VALUE_SEPARATOR = ' | ';
/** Joins the components of a term. */
const PART_SEPARATOR = ', ';

/** The term of `target` in every publication language; undefined = no term. */
export async function resolveTermRecord(
	target: TermTarget,
	deps: TermRecordDeps,
	path: ReadonlySet<string> = new Set(),
): Promise<TermRecord | undefined> {
	const key = `${target.sectionTipo}_${target.sectionId}`;
	// Terms quoting each other (A → B → A) have no finite value.
	if (path.has(key)) return undefined;
	const parts = await deps.partsOf(target);
	if (parts === null) return undefined;

	const trail = new Set([...path, key]);
	const langs = [...new Set([...deps.langs, ...mainLangOf(deps)])];
	const slots = new Map<string, string[]>(langs.map((lang) => [lang, []]));
	for (const part of parts) {
		const texts = await partTexts(part, langs, deps, trail);
		for (const [lang, text] of texts) slots.get(lang)?.push(text);
	}
	const byLang = joinedSlots(slots);
	return byLang === undefined ? undefined : { byLang, targetSections: linkedSections(parts) };
}

/** The sections the term's links point to, in part order. */
const linkedSections = (parts: readonly TermPart[]): string[] =>
	parts.flatMap((part) =>
		part.kind === 'targets' ? part.targets.map((linked) => linked.sectionTipo) : [],
	);

/** The main language as a list: empty when there is none. */
const mainLangOf = (deps: TermRecordDeps): string[] =>
	deps.mainLang === null ? [] : [deps.mainLang];

/** The parts of every language joined; undefined when no part gave any language a slot. */
function joinedSlots(slots: ReadonlyMap<string, string[]>): Record<string, string> | undefined {
	if ([...slots.values()].every((texts) => texts.length === 0)) return undefined;
	const byLang: Record<string, string> = {};
	for (const [lang, texts] of slots) byLang[lang] = texts.join(PART_SEPARATOR);
	return byLang;
}

/** One part's text per language; a language it holds no SLOT for is absent. */
async function partTexts(
	part: TermPart,
	langs: readonly string[],
	deps: TermRecordDeps,
	trail: ReadonlySet<string>,
): Promise<Map<string, string>> {
	if (part.kind === 'text') return ownTexts(part.items, langs, deps);
	if (part.kind === 'rendered') return renderedTexts(part.byLang, langs);
	return linkedTexts(part.targets, langs, deps, trail);
}

/**
 * A component that holds an item keeps its slot even when every item is
 * empty: "Folguera Crespo et al., " is the published shape.
 */
function ownTexts(
	items: readonly TermItem[],
	langs: readonly string[],
	deps: TermRecordDeps,
): Map<string, string> {
	if (items.length === 0) return new Map();
	return new Map(langs.map((lang) => [lang, textInLang(items, lang, deps)]));
}

/** A part the core flat reader rendered: the languages it holds text in. */
function renderedTexts(
	byLang: Readonly<Record<string, string>>,
	langs: readonly string[],
): Map<string, string> {
	const out = new Map<string, string>();
	for (const lang of langs) {
		const text = byLang[lang] ?? '';
		if (text !== '') out.set(lang, text);
	}
	return out;
}

/** A part that is a relation: its targets' terms. */
async function linkedTexts(
	targets: readonly TermTarget[],
	langs: readonly string[],
	deps: TermRecordDeps,
	trail: ReadonlySet<string>,
): Promise<Map<string, string>> {
	const terms: TermRecord[] = [];
	for (const linked of targets) {
		// A refused record is never read (RCY-242).
		if (!(await deps.allowed(linked))) continue;
		const term = await resolveTermRecord(linked, deps, trail);
		if (term !== undefined) terms.push(term);
	}
	const out = new Map<string, string>();
	for (const lang of langs) {
		const texts = terms.map((term) => term.byLang[lang] ?? '').filter((text) => text !== '');
		if (texts.length > 0) out.set(lang, texts.join(VALUE_SEPARATOR));
	}
	return out;
}

/** The values of one component in `lang`, by the language order of the header. */
function textInLang(items: readonly TermItem[], lang: string, deps: TermRecordDeps): string {
	const stored = [...new Set(items.map((item) => item.lang))];
	const order = [lang, ...mainLangOf(deps), NOLAN, ...deps.langs];
	for (const candidate of [...order, ...stored]) {
		const values = items
			.filter((item) => item.lang === candidate && item.value !== '')
			.map((item) => item.value);
		if (values.length === 0) continue;
		// A component held only without language is not untranslated: that IS its value.
		const translated = candidate === lang || stored.every((held) => held === NOLAN);
		return translated || deps.untranslated === 'all'
			? values.join(VALUE_SEPARATOR)
			: (values[0] as string);
	}
	return '';
}

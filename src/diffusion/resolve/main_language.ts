/**
 * `calculated_references: "main_language"` — what a DERIVED reference gives, in the main language
 * whatever the row (WC-2026-12-24-diffusion-calculated-references). One component of one record
 * gives ONE language: the main one, else its language-neutral value, else the first project
 * language that holds text, else the first stored one. Pure.
 */

import type { MetaValueIR } from '../parsers/types.ts';
import type { ResolvedLink } from './record_ir.ts';
import { nodeTermForLang } from './rewriters.ts';

const holdsText = (atom: MetaValueIR): boolean => !('value' in atom) || (atom.value ?? '') !== '';

/** The language one component of one record is published in; undefined = it holds no text. */
function chosenLang(
	atoms: readonly MetaValueIR[],
	mainLang: string | null,
	langs: readonly string[],
): string | null | undefined {
	const held = new Set(
		atoms.filter((atom) => atom.lang === mainLang || holdsText(atom)).map((atom) => atom.lang),
	);
	return [mainLang, null, ...langs, ...held].find((lang) => held.has(lang));
}

/** A chain's terms, each reduced to its main-language text. */
function linkInMainLanguage(
	link: ResolvedLink,
	mainLang: string | null,
	langs: readonly string[],
): ResolvedLink {
	if (link.term === undefined) return link;
	return { ...link, term: { 'lg-nolan': nodeTermForLang(link, mainLang ?? '', mainLang, langs) } };
}

/** `atoms` as language-neutral values of the main language. */
export function inMainLanguage(
	atoms: readonly MetaValueIR[],
	mainLang: string | null,
	langs: readonly string[],
): MetaValueIR[] {
	const keyOf = ({ meta }: MetaValueIR) => `${meta?.leafRecord ?? ''}\u0000${meta?.tipo ?? ''}`;
	const sources = new Map<string, MetaValueIR[]>();
	for (const atom of atoms) {
		const key = keyOf(atom);
		const source = sources.get(key);
		if (source === undefined) sources.set(key, [atom]);
		else source.push(atom);
	}
	const chosen = new Map(
		[...sources].map(([key, held]) => [key, chosenLang(held, mainLang, langs)] as const),
	);
	return atoms.flatMap((atom): MetaValueIR[] => {
		if (atom.kind === 'chain') {
			return [
				{ ...atom, links: atom.links.map((link) => linkInMainLanguage(link, mainLang, langs)) },
			];
		}
		const lang = chosen.get(keyOf(atom));
		if (lang !== undefined && atom.lang !== lang) return [];
		return [{ ...atom, lang: null }];
	});
}

/**
 * Section labels in the main language, written into EVERY row language: a label is known by its
 * section alone, so a neutral copy beside a stored reference's label would never be shown.
 */
export function labelsInMainLanguage(
	labels: readonly MetaValueIR[],
	mainLang: string | null,
	langs: readonly string[],
): MetaValueIR[] {
	const neutral = inMainLanguage(labels, mainLang, langs);
	if (langs.length === 0) return neutral;
	return neutral.flatMap((label) => langs.map((lang) => ({ ...label, lang }) as MetaValueIR));
}

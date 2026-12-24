/**
 * The language tags a SOURCE document writes for this installation's data languages: what an
 * importer looks for in an `xml:lang`. The two-letter ISO 639-1 code, else the three-letter
 * code the language is stored under (`lg-ast` → `ast`, a BCP 47 tag as it is). TOTAL over the
 * languages: one without a two-letter code is never left out, or its texts would be dropped as
 * "not installed" (RDA-921). `lg-nolan` is no language.
 */

import { getAlpha2FromCode } from '../resolve/lang_names.ts';
import { installedDataLangs } from '../section/record/save_component.ts';

/** One data language and the tag its texts carry in a source document. */
export interface DataLangTag {
	readonly code: string;
	/** Its ISO 639-1 code, else its three-letter one. */
	readonly alpha2: string;
}

export function dataLangTags(codes: readonly string[] = installedDataLangs()): DataLangTag[] {
	return codes
		.filter((code) => code !== 'lg-nolan')
		.map((code) => ({ code, alpha2: getAlpha2FromCode(code) ?? code.replace('lg-', '') }));
}

/**
 * The language tags a SOURCE document writes for this installation's data languages: what an
 * importer looks for in an `xml:lang` — langTagFromCode, the one rule the RDF writer uses too.
 * TOTAL over the languages: one whose code has no tag keeps its bare code, never left out, or its
 * texts would be dropped as "not installed" (RDA-921). `lg-nolan` is no language.
 */

import { langTagFromCode } from '../resolve/lang_names.ts';
import { installedDataLangs } from '../section/record/save_component.ts';

/** One data language and the tag its texts carry in a source document. */
export interface DataLangTag {
	readonly code: string;
	/** Its language tag (langTagFromCode). */
	readonly alpha2: string;
}

export function dataLangTags(codes: readonly string[] = installedDataLangs()): DataLangTag[] {
	return codes
		.filter((code) => code !== 'lg-nolan')
		.map((code) => ({ code, alpha2: langTagFromCode(code) ?? code.replace('lg-', '') }));
}

/**
 * Language display helpers — TS port of lang::get_name_from_code and
 * lang::get_alpha2_from_code (core/common/class.lang.php).
 *
 * get_name_from_code resolves a `lg-<code>` to its human name in the requested
 * lang (fallback: install data lang, then any), reading the langs section (lg1)
 * from matrix_langs. get_alpha2_from_code is the fixed ISO 639-1 map the HTML5
 * <track> element expects. Used by the component_av subtitles descriptor.
 */

import { sql } from '../db/postgres.ts';
import { createDataCache } from '../ontology/cache_factory.ts';
import { currentSectionDataGeneration, memoizeDataReadAt } from '../section_record/save_event.ts';
import { currentDataLang } from './request_lang.ts';

const LANGS_SECTION_TIPO = 'lg1';
const LANGS_TABLE = 'matrix_langs';
const TERM_TIPO = 'hierarchy25'; // DEDALO_THESAURUS_TERM_TIPO — the language name
const CODE_TIPO = 'hierarchy41'; // DEDALO_THESAURUS_CODE_TIPO — the tld code
const NOLAN = 'lg-nolan';

interface LangName {
	lang: string;
	value: string;
}
// Data-derived (matrix_langs lg1 records): a lang-record write re-resolves.
const nameCache = createDataCache<string, string | null>((cache, sectionTipo) => {
	if (sectionTipo === LANGS_SECTION_TIPO) cache.clear();
});

/**
 * PHP lang::fallback_lang_value: requested lang → request data lang → any.
 * `dataLang` is an EXPLICIT parameter (DEC-13 rule 1): the caller resolves the
 * ambient value once and uses it for both the cache key and this fallback —
 * an ambient read inside a cached builder was the S3-21/S3-59 bleed.
 */
function fallbackLangValue(names: LangName[], lang: string, dataLang: string): string | null {
	const exact = names.find((name) => name.lang === lang);
	if (exact?.value) return exact.value;
	const main = names.find((name) => name.lang === dataLang);
	if (main?.value) return main.value;
	const any = names.find((name) => name.value);
	return any?.value ?? null;
}

/**
 * The human name of a language code (PHP lang::get_name_from_code). Returns null
 * for the lg-nolan sentinel or an unknown code.
 */
export async function getLangNameFromCode(
	langCode: string,
	lang: string = currentDataLang(),
): Promise<string | null> {
	if (langCode === NOLAN) return null;
	// The fallback consults the request data lang, so the key carries BOTH lang
	// dimensions (S3-21/S3-59: an unkeyed fallback dimension served requester
	// A's data-lang fallback to requester B).
	const dataLang = currentDataLang();
	const cacheKey = `${langCode}_${lang}_${dataLang}`;
	const cached = nameCache.get(cacheKey);
	if (cached !== undefined) return cached;
	const generation = currentSectionDataGeneration(); // before the first await (RCX-271 class)
	const code = langCode.replace('lg-', '');
	const rows = (await sql.unsafe(
		`SELECT "string"->'${TERM_TIPO}' AS names
		 FROM "${LANGS_TABLE}"
		 WHERE section_tipo = $1 AND "string"->'${CODE_TIPO}'->0->>'value' = $2
		 LIMIT 1`,
		[LANGS_SECTION_TIPO, code],
	)) as { names: LangName[] | null }[];
	const names = Array.isArray(rows[0]?.names) ? (rows[0]?.names as LangName[]) : [];
	const name = fallbackLangValue(names, lang, dataLang);
	memoizeDataReadAt(nameCache, cacheKey, name, generation);
	return name;
}

/**
 * PHP lang::get_alpha2_from_code — the ISO 639-1 map, COMPLETE: every language that has a
 * two-letter code (RDA-921: with PHP's 21 entries, Chinese, Korean, Hindi, Bengali and Urdu,
 * which the installer offers, had none, and the RDF doors dropped or held back their texts).
 * null = ISO 639-1 has no code for it. ORDER matters: the first of two languages owns the code
 * ({@link ownAlpha2FromCode}).
 */
const ALPHA2_MAP: Readonly<Record<string, string>> = {
	'lg-spa': 'es',
	'lg-eng': 'en',
	'lg-cat': 'ca',
	'lg-vlca': 'ca', // Valencian shares the Catalan ISO 639-1 code
	'lg-fra': 'fr',
	'lg-eus': 'eu',
	'lg-por': 'pt',
	'lg-ara': 'ar',
	'lg-rus': 'ru',
	'lg-ell': 'el',
	'lg-deu': 'de',
	'lg-ita': 'it',
	'lg-lat': 'la',
	'lg-glg': 'gl',
	'lg-nep': 'ne',
	'lg-nob': 'no',
	'lg-swe': 'sv',
	'lg-nld': 'nl',
	'lg-zho': 'zh',
	'lg-jpn': 'ja',
	'lg-arb': 'ar', // Standard Arabic: 'lg-ara' owns the code
	'lg-chi': 'zh', // the installer's Chinese (ISO 639-2/B): 'lg-zho' owns the code
	'lg-aar': 'aa',
	'lg-abk': 'ab',
	'lg-afr': 'af',
	'lg-aka': 'ak',
	'lg-amh': 'am',
	'lg-arg': 'an',
	'lg-asm': 'as',
	'lg-ava': 'av',
	'lg-ave': 'ae',
	'lg-aym': 'ay',
	'lg-aze': 'az',
	'lg-bak': 'ba',
	'lg-bam': 'bm',
	'lg-bel': 'be',
	'lg-ben': 'bn',
	'lg-bis': 'bi',
	'lg-bod': 'bo',
	'lg-bos': 'bs',
	'lg-bre': 'br',
	'lg-bul': 'bg',
	'lg-ces': 'cs',
	'lg-cha': 'ch',
	'lg-che': 'ce',
	'lg-chu': 'cu',
	'lg-chv': 'cv',
	'lg-cor': 'kw',
	'lg-cos': 'co',
	'lg-cre': 'cr',
	'lg-cym': 'cy',
	'lg-dan': 'da',
	'lg-div': 'dv',
	'lg-dzo': 'dz',
	'lg-epo': 'eo',
	'lg-est': 'et',
	'lg-ewe': 'ee',
	'lg-fao': 'fo',
	'lg-fas': 'fa',
	'lg-fij': 'fj',
	'lg-fin': 'fi',
	'lg-fry': 'fy',
	'lg-ful': 'ff',
	'lg-gla': 'gd',
	'lg-gle': 'ga',
	'lg-glv': 'gv',
	'lg-grn': 'gn',
	'lg-guj': 'gu',
	'lg-hat': 'ht',
	'lg-hau': 'ha',
	'lg-heb': 'he',
	'lg-her': 'hz',
	'lg-hin': 'hi',
	'lg-hmo': 'ho',
	'lg-hrv': 'hr',
	'lg-hun': 'hu',
	'lg-hye': 'hy',
	'lg-ibo': 'ig',
	'lg-ido': 'io',
	'lg-iii': 'ii',
	'lg-iku': 'iu',
	'lg-ile': 'ie',
	'lg-ina': 'ia',
	'lg-ind': 'id',
	'lg-ipk': 'ik',
	'lg-isl': 'is',
	'lg-jav': 'jv',
	'lg-kal': 'kl',
	'lg-kan': 'kn',
	'lg-kas': 'ks',
	'lg-kat': 'ka',
	'lg-kau': 'kr',
	'lg-kaz': 'kk',
	'lg-khm': 'km',
	'lg-kik': 'ki',
	'lg-kin': 'rw',
	'lg-kir': 'ky',
	'lg-kom': 'kv',
	'lg-kon': 'kg',
	'lg-kor': 'ko',
	'lg-kua': 'kj',
	'lg-kur': 'ku',
	'lg-lao': 'lo',
	'lg-lav': 'lv',
	'lg-lim': 'li',
	'lg-lin': 'ln',
	'lg-lit': 'lt',
	'lg-ltz': 'lb',
	'lg-lub': 'lu',
	'lg-lug': 'lg',
	'lg-mah': 'mh',
	'lg-mal': 'ml',
	'lg-mar': 'mr',
	'lg-mkd': 'mk',
	'lg-mlg': 'mg',
	'lg-mlt': 'mt',
	'lg-mon': 'mn',
	'lg-mri': 'mi',
	'lg-msa': 'ms',
	'lg-mya': 'my',
	'lg-nau': 'na',
	'lg-nav': 'nv',
	'lg-nbl': 'nr',
	'lg-nde': 'nd',
	'lg-ndo': 'ng',
	'lg-nno': 'nn',
	'lg-nor': 'no',
	'lg-nya': 'ny',
	'lg-oci': 'oc',
	'lg-oji': 'oj',
	'lg-ori': 'or',
	'lg-orm': 'om',
	'lg-oss': 'os',
	'lg-pan': 'pa',
	'lg-pli': 'pi',
	'lg-pol': 'pl',
	'lg-pus': 'ps',
	'lg-que': 'qu',
	'lg-roh': 'rm',
	'lg-ron': 'ro',
	'lg-run': 'rn',
	'lg-sag': 'sg',
	'lg-san': 'sa',
	'lg-sin': 'si',
	'lg-slk': 'sk',
	'lg-slv': 'sl',
	'lg-sme': 'se',
	'lg-smo': 'sm',
	'lg-sna': 'sn',
	'lg-snd': 'sd',
	'lg-som': 'so',
	'lg-sot': 'st',
	'lg-sqi': 'sq',
	'lg-srd': 'sc',
	'lg-srp': 'sr',
	'lg-ssw': 'ss',
	'lg-sun': 'su',
	'lg-swa': 'sw',
	'lg-tah': 'ty',
	'lg-tam': 'ta',
	'lg-tat': 'tt',
	'lg-tel': 'te',
	'lg-tgk': 'tg',
	'lg-tgl': 'tl',
	'lg-tha': 'th',
	'lg-tir': 'ti',
	'lg-ton': 'to',
	'lg-tsn': 'tn',
	'lg-tso': 'ts',
	'lg-tuk': 'tk',
	'lg-tur': 'tr',
	'lg-twi': 'tw',
	'lg-uig': 'ug',
	'lg-ukr': 'uk',
	'lg-urd': 'ur',
	'lg-uzb': 'uz',
	'lg-ven': 've',
	'lg-vie': 'vi',
	'lg-vol': 'vo',
	'lg-wln': 'wa',
	'lg-wol': 'wo',
	'lg-xho': 'xh',
	'lg-yid': 'yi',
	'lg-yor': 'yo',
	'lg-zha': 'za',
	'lg-zul': 'zu',
};

export function getAlpha2FromCode(langCode: string): string | null {
	return ALPHA2_MAP[langCode] ?? null;
}

/**
 * The language tag (`xml:lang`, BCP 47) a document carries for a stored language: its ISO 639-1
 * code, else the three-letter code it is stored under (`lg-ast` → `ast`, a tag as it is). null =
 * neither (`lg-nolan` too). THE one rule of every reader and writer of tags (RDA-921): a language
 * with no two-letter code lost its texts, or held back its record.
 */
export function langTagFromCode(langCode: string): string | null {
	return getAlpha2FromCode(langCode) ?? /^lg-([a-z]{3})$/.exec(langCode)?.[1] ?? null;
}

/**
 * The ISO 639-1 code of the ONE language that owns it — the first of the map — else null: for a
 * consumer that uses the code as a NAME, where two languages must not collide (the xml writer).
 */
export function ownAlpha2FromCode(langCode: string): string | null {
	const alpha2 = getAlpha2FromCode(langCode);
	const owner = Object.keys(ALPHA2_MAP).find((code) => ALPHA2_MAP[code] === alpha2);
	return owner === langCode ? alpha2 : null;
}

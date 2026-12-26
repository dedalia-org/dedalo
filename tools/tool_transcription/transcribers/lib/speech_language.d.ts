/** Types for `speech_language.js` — shared by the page, the server submit and the gates. */

export declare const MODEL_LANGUAGES: ReadonlySet<string>;

export declare function speech_language(
	json_langs: readonly { dd_lang: string; tld2: string }[] | null,
	dd_lang: string,
): string | null;

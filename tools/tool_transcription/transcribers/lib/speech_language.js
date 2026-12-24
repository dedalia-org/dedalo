// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/**
 * SPEECH_LANGUAGE
 * The language a recogniser is told the recording is in. ONE rule for the browser engine
 * and for the server submit (tool_transcription/server/index.ts): the 139 languages of
 * core/common/js/lang.json plus the codes below, held to the ones the speech model knows.
 *
 * It never answers a language that is not the one asked for (RDA-1417): a recording
 * announced as English comes back as English-looking text, and nothing on screen says why.
 *
 * Pure, no imports: the page, the server and the gates load the same file.
 */

/**
 * The codes the speech models take (the language tokens of the Whisper tokenizer; gate:
 * transcription_local_asr compares it with the vendored runtime's own table).
 */
export const MODEL_LANGUAGES = new Set(
	(
		'en zh de es ru ko fr ja pt tr pl ca nl ar sv it id hi fi vi he uk el ms cs ro da hu ta no th ur ' +
		'hr bg lt la mi ml cy sk te fa lv bn sr az sl kn et mk br eu is hy ne mn bs kk sq sw gl mr pa si ' +
		'km sn yo so af oc ka be tg sd gu am yi lo uz fo ht ps tk nn mt sa lb my bo tl mg as tt haw ln ' +
		'ha ba jw su'
	).split(' '),
);

// Languages the models know that lang.json lacks, or spells with another code.
const OWN_CODES = {
	'lg-arb': 'ar',
	'lg-bod': 'bo',
	'lg-chi': 'zh', // the code the installer offers (install/lang_catalog.ts); lang.json: lg-zho
	'lg-cmn': 'zh',
	'lg-haw': 'haw',
	'lg-jav': 'jw',
	'lg-lin': 'ln',
	'lg-mlg': 'mg',
	'lg-mri': 'mi',
	'lg-msa': 'ms',
	'lg-nob': 'no',
	'lg-nor': 'no',
	'lg-sna': 'sn',
	'lg-swa': 'sw',
	'lg-yor': 'yo',
};

/**
 * SPEECH_LANGUAGE
 * @param {Array<{dd_lang:string, tld2:string}>|null} json_langs - lang.json, null when unread
 * @param {string} dd_lang - 'lg-spa'
 * @returns {string|null} 'es'; null when the models do not know the language (or the list
 *   that would say so could not be read)
 */
export const speech_language = function (json_langs, dd_lang) {
	const listed = (json_langs || []).find((item) => item.dd_lang === dd_lang);
	const code = OWN_CODES[dd_lang] || listed?.tld2;

	return MODEL_LANGUAGES.has(code) ? code : null;
}; //end speech_language

// @license-end

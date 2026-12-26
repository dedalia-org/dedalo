// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*eslint no-undef: "error"*/

/**
 * FILENAME_FIELD_LETTER
 * The 'Suffix indicates field' letter of an import filename: the 1–2 letters
 * after a MANDATORY '-' at the very end of the name, before the extension.
 *   '15-img-B.jpg' → 'B'    '15-b.jpg' → 'b'
 *   '15-img_b.jpg' → ''     '15-foto1a.jpg' → ''    '15-interview.jpg' → ''
 *
 * This is the documented grammar (docs/using/tools/using_import_files.md) and
 * the server's (tools/tool_import_files/server/filename_grammar.ts
 * parseFilename → letter), step for step: extension, leading section_id
 * digits, then the trailing '-<letter>'. The client used a looser pattern
 * (an optional dash) that routed '_b', '1a', ' 2b' endings to a portal field
 * the server grammar gives no field (RCX-170). Gate:
 * test/unit/import_files_field_letter.test.ts — this function equals the
 * server parse over a corpus. Pure, dependency-free.
 * @param {string} file_name
 * @returns {string} the letter(s), '' when the name selects no field
 */
export const filename_field_letter = function (file_name) {
	const ext_match = /^(.*)\.([a-zA-Z0-9]{2,8})$/.exec(String(file_name ?? ''));
	if (ext_match === null || !/[a-zA-Z]/.test(ext_match[2])) {
		return '';
	}
	const stem = ext_match[1] ?? '';
	const id_match = /^(\d+)/.exec(stem);
	const remainder = stem.slice(id_match !== null ? id_match[1].length : 0);
	const letter_match = /-([a-zA-Z]{1,2})$/.exec(remainder);

	return letter_match !== null ? letter_match[1] : '';
}; //end filename_field_letter

// @license-end

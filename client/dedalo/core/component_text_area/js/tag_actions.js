// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*eslint no-undef: "error"*/

// What the dialogs and shortcuts of a text's marks do with their data, apart from their nodes.

// imports
import { same_section_id } from '../../common/js/utils/index.js';

/**
 * SET_TAG_LOCATOR
 * ONE LOCATOR BY TAG, for the reference and the draw dialogs: `new_locator` becomes the only
 * locator of its tag. The previous ones are replaced, not kept: keeping them piled up every
 * pick of the tag, which stayed indexed under a term the user had replaced.
 * - already linked to the tag: only the others are unlinked (link_records would refuse it as
 *   `duplicate` before its removes run).
 * - else `replace_entries` removes them in the SAME save as the insert.
 * (!) No toast on a refusal: a server refusal was already noticed by error_dispatch, and a
 * client data_limit refusal raised its own alert.
 * @param {Object} tags_component - The portal that stores the locators of the tags
 * @param {Array<Object>} previous - The stored locators of the tag (may be empty)
 * @param {Object} new_locator - With its tag_id and tag_type
 * @returns {Promise<boolean>} True when the tag holds the new locator. False = nothing was
 *   saved: the dialog stays open.
 */
export const set_tag_locator = async function (tags_component, previous, new_locator) {
	const is_new = (el) =>
		el.section_tipo === new_locator.section_tipo &&
		same_section_id(el.section_id, new_locator.section_id);
	const stale = previous.filter((el) => !is_new(el));

	if (stale.length < previous.length) {
		return stale.length < 1 || (await tags_component.unlink_record(stale)) === true;
	}

	const outcome = await tags_component.link_records([new_locator], { replace_entries: previous });
	// `duplicate` is benign: the locator is linked to this tag already
	const landed =
		outcome.linked.length === 1 || outcome.refused.some((el) => el.reason === 'duplicate');
	if (!landed) {
		console.error('(!) [set_tag_locator] locator NOT saved: link refused', outcome.refused);
	}

	return landed;
}; //end set_tag_locator

/**
 * DELETE_NOTE
 * Deletes the note record and THEN its mark. In this order: a mark taken out first is stored
 * by the field's own save, and a note the server refused to delete stays with nothing in the
 * text pointing to it. (delete_section shows the refusal.)
 * @param {Object} options
 * @param {Object} options.note_section - The built section instance of the note
 * @param {Object} options.text_editor
 * @param {Object} options.view_tag - The mark
 * @returns {Promise<boolean>} False = nothing was deleted, here or in the server
 */
export const delete_note = async function ({ note_section, text_editor, view_tag }) {
	const { section_tipo, section_id } = note_section;

	const deleted = await note_section.delete_section({
		sqo: {
			section_tipo: [section_tipo],
			filter_by_locators: [{ section_tipo, section_id }],
			limit: 1,
		},
		delete_mode: 'delete_record',
	});
	if (deleted !== true) {
		return false;
	}

	await text_editor.delete_tag(view_tag);
	// text_area. Set the text_editor in dirty mode to save the change
	text_editor.set_dirty(true);

	return true;
}; //end delete_note

/**
 * BUILD_LANG_TAG
 * The mark of a language change, the same one from the languages list and from its shortcut.
 * @param {Object} self - component_text_area instance
 * @param {Object} text_editor
 * @param {Object} lang - An entry of page_globals.dedalo_projects_default_langs
 * @returns {Object} The view tag, for text_editor.set_content
 */
export const build_lang_tag = function (self, text_editor, lang) {
	const type = 'lang';
	const tag_id = String(parseInt(self.get_last_tag_id(type, text_editor)) + 1);

	return self.build_view_tag_obj(
		{
			type: type,
			label: lang.value.split('-')[1],
			tag_id: tag_id,
			state: 'a',
			data: [lang.value], // (!) a list: tag_data_object_to_string drops a bare string
		},
		tag_id,
	);
}; //end build_lang_tag

/**
 * LANG_OF_TAG
 * The language a stored mark names. One with no data (the shortcut stored them so until
 * 2026-12) names it by its label only ('spa').
 * @param {Object} view_tag - {data: "['lg-spa']", label: 'spa'}
 * @param {Array<Object>} langs - page_globals.dedalo_projects_default_langs
 * @returns {string} The name of the language, or what the mark holds
 */
export const lang_of_tag = function (view_tag, langs) {
	// 'null' is how an attribute holds the missing data of such a mark
	const stored = JSON.parse((view_tag.data || 'null').replace(/'/g, '"'));
	const code = stored?.[0] || `lg-${view_tag.label}`;

	return langs.find((el) => el.value === code)?.label || String(code);
}; //end lang_of_tag

// @license-end

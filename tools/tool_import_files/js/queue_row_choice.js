// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*eslint no-undef: "error"*/

/**
 * QUEUE_ROW_CHOICE
 * Which target field and processor a queued file carries: the row's own two selects,
 * which are what IMPORT sends. Gate: test/unit/import_files_field_letter.test.ts.
 */

// imports
import { filename_field_letter } from './filename_field_letter.js';

/**
 * ASSIGN_SUFFIX_FIELD
 * Points ONE queued file at the field its name selects ("Suffix indicates field").
 * The server's '-<letter>' grammar (filename_field_letter, RCX-170) names a ddo_map
 * entry with role 'component_option' by its map_name (case-insensitive), e.g.
 * "123-interview-A.jpg" → map_name 'A'. A name that selects no field keeps the row's
 * choice.
 *
 * @param {Object} self - tool_import_files instance (tool_config)
 * @param {Object} entry - The queue entry (name, previewElement)
 * @returns {void}
 */
export const assign_suffix_field = (self, entry) => {
	const select = entry.previewElement.querySelector('.option_component_select');
	const letter = filename_field_letter(entry.name).toUpperCase();
	if (!select || letter === '') {
		return;
	}

	const target_portal = self.tool_config.ddo_map.find(
		(el) => el.role === 'component_option' && el.map_name?.toUpperCase() === letter,
	);
	if (target_portal) {
		select.value = target_portal.tipo;
	}
}; //end assign_suffix_field

/**
 * ASSIGN_GLOBAL_FIELD
 * Points ONE queued file at the global Target field: what the operator sees above the
 * queue is what a row without a choice of its own means.
 *
 * @param {Object} options_container - `select_options`, the global selector
 * @param {Object} entry - The queue entry (previewElement)
 * @returns {void}
 */
export const assign_global_field = (options_container, entry) => {
	const select = entry.previewElement.querySelector('.option_component_select');
	if (select && options_container.select_options) {
		select.value = options_container.select_options.value;
	}
}; //end assign_global_field

/**
 * START_ADDED_ROW
 * Gives the row of a file that has JUST been queued its starting choices: the global
 * Target field and Processor, then the field its suffix names when "Suffix indicates
 * field" is on.
 *
 * It touches that row only. The operator chooses first and drops afterwards, or drops,
 * corrects some rows and drops more: re-assigning the whole queue on every added file
 * sent media to the wrong portal without a word (RDA-063).
 *
 * @param {Object} self - tool_import_files instance
 * @param {Object} options_container - The global controls
 * @param {Object} entry - The queue entry that was added
 * @returns {void}
 */
export const start_added_row = (self, options_container, entry) => {
	assign_global_field(options_container, entry);

	const select_processor = entry.previewElement.querySelector('.file_processor_select');
	if (select_processor && options_container.select_processor) {
		select_processor.value = options_container.select_processor.value;
	}

	if (options_container.control_field_check_box.checked) {
		assign_suffix_field(self, entry);
	}
}; //end start_added_row

// @license-end

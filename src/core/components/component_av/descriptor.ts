/**
 * component_av — audio/video media component (PHP core/component_av). Stores its
 * data in the shared `media` column. Not class-translatable.
 */
import type { ComponentModel } from '../types.ts';

export const component_av: ComponentModel = {
	model: 'component_av',
	flatValue: 'media',
	column: 'media',
	render: 'text',
	importAppend: {
		refuse:
			'media: the file is the value — replace it through the media tools, there is nothing to append',
	},
	monovalue: true,
	emitHook: 'media',
	// translatable node → one item per language, cut into language lanes (isLangSlicedKey)
	langSlicedWhenTranslatable: true,
	sortable: false, // PHP component_media_common::get_sortable() → false
};

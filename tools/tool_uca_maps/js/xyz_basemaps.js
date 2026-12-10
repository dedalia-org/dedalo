// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*eslint no-undef: "error"*/

/**
 * XYZ_BASEMAPS
 * The XYZ layers a user adds, saved in the record (`map_sources.js`) and drawn by the
 * component as overlays. The base map is core's: OpenStreetMap, and any administrator
 * default core offers in its layer control (`build_source_layers`). The tool adds none.
 */

import { safe_url, strip_tags } from '../../../core/common/js/utils/util.js';
import { MAX_SOURCE_ZOOM, XYZ_PLACEHOLDERS } from './core_limits.js';
import { add_source, delete_source, plain_attribution, save_error_text } from './map_sources.js';
import { populate_saved_basemaps, render_xyz_basemaps_panel } from './render_xyz_basemaps.js';
import {
	create_toolbar_button,
	create_toolbar_panel,
	is_toolbar_panel_visible,
	remove_toolbar_button,
	remove_toolbar_panel,
	set_toolbar_panel_visible,
} from './toolbar.js';

/**
 * ATTACH_XYZ_BASEMAPS
 * Builds the button and panel. Idempotent.
 *
 * @param {Object} self - tool_uca_maps instance
 * @returns {void}
 */
export const attach_xyz_basemaps = function (self) {
	if (self.xyz_control || !self.geolocation || !self.geolocation.map) {
		return;
	}

	const title = self.get_tool_label('xyz_control_title') || 'XYZ basemaps';

	self.xyz_control = create_toolbar_button(self, {
		title: title,
		icon: 'xyz_basemaps',
		class_name: 'uca-maps-xyz-control',
		on_click: () => toggle_xyz_panel(self),
	});

	self.xyz_panel = create_toolbar_panel(self, {
		class_name: 'uca-maps-xyz-panel',
		centered: true,
		title: title,
	});
	render_xyz_basemaps_panel(self, self.xyz_panel);
}; //end attach_xyz_basemaps

/**
 * TOGGLE_XYZ_PANEL
 * Reads the panel's real state, never a flag: a sibling opening closes this one
 * without passing here.
 *
 * @param {Object} self
 * @returns {void}
 */
const toggle_xyz_panel = function (self) {
	const next_visible = !is_toolbar_panel_visible(self.xyz_panel);

	if (next_visible) {
		populate_saved_basemaps(self, self.xyz_panel);
	}

	set_toolbar_panel_visible(self, self.xyz_panel, self.xyz_control, next_visible);
}; //end toggle_xyz_panel

/**
 * VALIDATE_BASEMAP_FIELDS
 * The checks the server makes on a stored source, said first in the panel's words: an
 * absolute http(s) template (`safe_url`, the app's scheme allowlist) with `{z}`, `{x}` and
 * `{y}` and no other placeholder, and plain-text attribution. The attribution is required:
 * a stored source has no name of its own, and the layer control lists it by its attribution.
 *
 * @param {Object} self
 * @param {Object} fields - {url, attribution, minzoom, maxzoom} (raw form strings)
 * @returns {{ok: boolean, error?: string, source?: Object}} source: an id-less xyz source
 */
const validate_basemap_fields = function (self, fields) {
	const raw_url = String(fields.url || '').trim();
	// strip_tags DECODES entities (`&lt;b&gt;` is `<b>`): the server refuses `<` and `>`
	const attribution = plain_attribution(strip_tags(String(fields.attribution || '')));
	const minzoom = parseInt(fields.minzoom, 10);
	const maxzoom = parseInt(fields.maxzoom, 10);

	if (!raw_url) {
		return {
			ok: false,
			error: self.get_tool_label('xyz_error_url_required') || 'The base map URL is required.',
		};
	}
	const url = /^https?:\/\//i.test(raw_url) ? safe_url(raw_url) : null;
	if (!url) {
		return {
			ok: false,
			error: self.get_tool_label('xyz_error_url_invalid') || 'Please enter a valid URL.',
		};
	}
	const placeholders = url.match(/\{[^}]*\}/g) || [];
	if (
		!XYZ_PLACEHOLDERS.every((placeholder) => placeholders.includes(placeholder)) ||
		placeholders.some((placeholder) => !XYZ_PLACEHOLDERS.includes(placeholder))
	) {
		return {
			ok: false,
			error:
				self.get_tool_label('xyz_error_placeholders') ||
				'The URL must contain {z}, {x} and {y}, and no other placeholder such as {s}.',
		};
	}
	if (!attribution) {
		return {
			ok: false,
			error:
				self.get_tool_label('xyz_error_attribution_required') ||
				'The attribution is required: it names the layer on the map.',
		};
	}
	if (!Number.isInteger(minzoom) || minzoom < 0 || minzoom > MAX_SOURCE_ZOOM) {
		return {
			ok: false,
			error:
				self.get_tool_label('xyz_error_minzoom') || 'Min zoom must be an integer between 0 and 22.',
		};
	}
	if (!Number.isInteger(maxzoom) || maxzoom < 0 || maxzoom > MAX_SOURCE_ZOOM) {
		return {
			ok: false,
			error:
				self.get_tool_label('xyz_error_maxzoom') || 'Max zoom must be an integer between 0 and 22.',
		};
	}
	if (minzoom > maxzoom) {
		return {
			ok: false,
			error:
				self.get_tool_label('xyz_error_zoom_range') || 'Min zoom cannot be greater than max zoom.',
		};
	}

	return {
		ok: true,
		source: {
			type: 'xyz',
			url: url,
			params: { min_zoom: minzoom, max_zoom: maxzoom },
			attribution: attribution,
		},
	};
}; //end validate_basemap_fields

/**
 * ADD_BASEMAP
 * "Add and save": the layer is saved in the record, then the component draws it through
 * the tile proxy and it is switched on, as v6 activates a new base map.
 *
 * @param {Object} self
 * @param {Object} fields - see validate_basemap_fields
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
export const add_basemap = async function (self, fields) {
	const validation = validate_basemap_fields(self, fields);
	if (!validation.ok) {
		return validation;
	}

	const result = await add_source(self, validation.source);
	if (!result.ok) {
		return {
			ok: false,
			error: save_error_text(
				self,
				result,
				self.get_tool_label('xyz_error_save') || 'The base map could not be saved.',
			),
		};
	}

	return { ok: true };
}; //end add_basemap

/**
 * DELETE_SAVED_BASEMAP
 * Removes an XYZ layer from the record and saves.
 *
 * @param {Object} self
 * @param {number} id - the stored source's number
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
export const delete_saved_basemap = async function (self, id) {
	const result = await delete_source(self, id);
	if (!result.ok) {
		return {
			ok: false,
			error: save_error_text(
				self,
				result,
				self.get_tool_label('xyz_error_save') || 'The base map could not be saved.',
			),
		};
	}

	return { ok: true };
}; //end delete_saved_basemap

/**
 * DETACH_XYZ_BASEMAPS
 * Removes the button and panel. The saved layers are the record's, drawn by the
 * component: they stay.
 *
 * @param {Object} self
 * @returns {void}
 */
export const detach_xyz_basemaps = function (self) {
	try {
		remove_toolbar_button(self, self.xyz_control);
		remove_toolbar_panel(self, self.xyz_panel);
	} finally {
		self.xyz_control = null;
		self.xyz_panel = null;
	}
}; //end detach_xyz_basemaps

// @license-end

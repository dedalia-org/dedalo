// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global SHOW_DEVELOPER, L */
/*eslint no-undef: "error"*/

/**
 * TOOL_UCA_MAPS
 * Native port of v6 `tool_leaflet_special_tools`, opened as `attach`: attach() puts
 * one toolbar button (+ panel) per functionality on the LIVE map, detach() takes
 * them off and gives the map back as it was. Core calls both (tool_common.js
 * view_attach): on the tool's button, and around every re-render of the component.
 */

import { common } from '../../../core/common/js/common.js';
import { event_manager } from '../../../core/common/js/event_manager.js';
// imports
import { pause } from '../../../core/common/js/utils/index.js';
import { get_caller_by_model } from '../../../core/common/js/utils/util.js';
import { tool_common, wire_tool } from '../../../core/tools_common/js/tool_common.js';
import {
	attach_administrative_units,
	detach_administrative_units,
} from './administrative_units.js';
import { attach_catastro, detach_catastro } from './catastro.js';
import { client_error } from './client_error.js';
import { attach_geolocate, detach_geolocate } from './geolocate.js';
import { is_image_editing, set_image_interactive } from './image_edit.js';
import {
	attach_image_overlays,
	detach_image_overlays,
	download_image,
	get_image_href,
	set_image_display,
	upload_image_file,
} from './image_upload.js';
import {
	add_legend_group,
	add_legend_symbol,
	attach_legend,
	delete_legend_group,
	delete_legend_symbol,
	detach_legend,
	move_legend_group,
	move_legend_symbol,
	set_legend_group_name,
	set_legend_symbol_drawing,
	set_legend_symbol_icon,
	set_legend_symbol_label,
	set_legend_title,
	set_legend_visible,
} from './legend.js';
import {
	attach_map_image_download_control,
	detach_map_image_download_control,
	download_map_image,
} from './map_image_download.js';
import {
	attach_console,
	compute_info,
	computed_property_keys,
	delete_property,
	detach_console,
	download_object_pdf,
	download_vector,
	format_polygon_area,
	has_geoman_edition,
	is_geoman_edition,
	is_protected_property_key,
	RESERVED_PROPERTY_KEYS,
	set_geoman_edition,
	set_hierarchy,
	set_object_color,
	set_property,
	set_style_field,
	sync_measurements,
	toggle_centroid,
	toggle_uncertainty,
} from './object_console.js';
import { fetch_elevation } from './object_elevation.js';
import {
	associate_image,
	external_images_enabled,
	import_linked_images,
	linked_images,
	object_image_url,
	object_images,
	remove_object_image,
} from './object_image.js';
import {
	attach_object_viewer,
	center_on_object,
	collect_objects,
	detach_object_viewer,
	set_object_display,
} from './object_viewer.js';
import { attach_onexone, detach_onexone } from './onexone.js';
import {
	attach_place_search,
	clear_place_search,
	detach_place_search,
	focus_place_result,
	search_places,
} from './place_search.js';
import { LOOKUP_TIMEOUT_MS } from './request_budgets.js';
import {
	add_roman_result,
	attach_roman_empire,
	cancel_roman_search_timer,
	clear_roman_search,
	close_roman_suggestions,
	detach_roman_empire,
	hold_roman_suggestions,
	search_roman,
} from './roman_empire.js';
import { roman_min_query } from './roman_min_query.js';
import { attach_scale_bar, detach_scale_bar } from './scale_bar.js';
import { attach_file_upload, detach_file_upload, upload_vector_file } from './vector_upload.js';
import {
	add_wms_layer,
	attach_wms_services,
	clear_wms_search,
	delete_wms_layer,
	detach_wms_services,
	search_wms_layers,
	set_wms_layer_opacity,
	toggle_wms_layer,
	wms_sources,
} from './wms_services.js';
import {
	add_basemap,
	attach_xyz_basemaps,
	delete_basemap,
	delete_saved_basemap,
	detach_xyz_basemaps,
	move_basemap,
} from './xyz_basemaps.js';

/** wait_for_map budget and poll interval. */
const MAP_WAIT_TIMEOUT_MS = 8000;
const MAP_WAIT_INTERVAL_MS = 100;

/**
 * TOOL_UCA_MAPS
 * Tool constructor. Declares the base tool fields and the first modules' state.
 * Not exhaustive: later modules create their own fields when they need them and
 * clear them in their detach_X.
 */
export const tool_uca_maps = function () {
	this.id = null;
	this.model = null;
	this.mode = null;
	this.node = null;
	this.ar_instances = null;
	this.events_tokens = null;
	this.status = null;
	this.type = null;
	this.caller = null;
	this.geolocation = null;
	this.map_ready = false;
	this.console_control = null;
	this.console_panel = null;
	this.active_console_layer = null;
	this._popupopen_handler = null;
	this._popupclose_handler = null;
	this._click_handler = null;
	this._pmcreate_handler = null;
	this._pmremove_handler = null;
	this._console_data_token = null;
	this.map_image_control = null;
	this.map_image_panel = null;
	this._map_image_direct_line = null;
	this._map_image_layers_handler = null;
	this.object_viewer_control = null;
	this.object_viewer_panel = null;
	this._object_viewer_data_token = null;
	this.onexone_control = null;
	this._onexone_popupopen_handler = null;
	this._onexone_pmremove_handler = null;
	this.xyz_control = null;
	this.xyz_panel = null;
	this.basemaps = null;
	this._xyz_tile_layers = null;
	this._xyz_took_over_tiles = false;
	this._xyz_created_layer_control = false;
	this._xyz_created_control_node = null;
	this._xyz_core_base = null;
	this.wms_control = null;
	this.wms_panel = null;
	this._wms_search_results = null;
	this._source_opacity = null;
	this._source_opacity_restore = null;
	this._wms_layeradd_handler = null;
	this.catastro_control = null;
	this._catastro_tile_layer = null;
	this._catastro_core_source = null;
	this._catastro_core_was_on = false;
	this._catastro_attribution = null;
	this._catastro_created_layer_control = false;
	this._catastro_click_handler = null;
	this._catastro_busy = false;
	this._catastro_credit = null;
	this.ua_control = null;
	this.ua_panel = null;
	this._ua_tile_layer = null;
	this._ua_core_source = null;
	this._ua_core_was_on = false;
	this._ua_attribution = null;
	this._ua_created_layer_control = false;
	this._ua_click_handler = null;
	this._ua_busy = false;
	this.upload_control = null;
	this.upload_panel = null;
	this._upload_busy = false;
	this._image_upload_busy = false;
	this._image_overlays = null;
	this._image_overlay_remove_handler = null;
	this._image_overlay_token = null;
	this._toolbar_bar = null;
	this._toolbar_resize_observer = null;
	this._toolbar_nodes = null;
}; //end tool_uca_maps

// wire_tool performs the standard prototype assignments (render/destroy/refresh/
// tool_request from tool_common/common). No render module: an attach tool is never
// rendered. destroy is then overridden below to add the map teardown.
wire_tool(tool_uca_maps);

/**
 * INIT
 * Seeds common tool properties via tool_common.prototype.init, then resolves
 * the LIVE component_geolocation instance this tool operates on.
 *
 * @param {Object} options - init options forwarded from open_tool
 * @returns {Promise<boolean>} the common_init sentinel value
 */
tool_uca_maps.prototype.init = async function (options) {
	const self = this;

	const common_init = await tool_common.prototype.init.call(this, options);

	try {
		// never a fixed-depth walk: the caller chain differs between edit, a list
		// cell and a portal. self.caller is set by tool_common.prototype.init above.
		self.geolocation = self.caller
			? get_caller_by_model(self.caller, 'component_geolocation')
			: null;

		if (!self.geolocation) {
			console.error(
				'tool_uca_maps: no component_geolocation found in the caller chain',
				self.caller,
			);
		}
	} catch (error) {
		self.error = error;
		console.error(error);
	}

	return common_init;
}; //end init

/**
 * BUILD
 * Loads the tool CSS but skips the default ddo_map loader: with no `ontology`
 * entry in register.json it would build a fresh, never-rendered
 * component_geolocation clone. This tool works on the live one (self.geolocation).
 *
 * @param {boolean} [autoload=false]
 * @returns {Promise<boolean>} the common_build sentinel value
 */
tool_uca_maps.prototype.build = async function (autoload = false) {
	const self = this;

	return tool_common.prototype.build.call(this, autoload, {
		load_ddo_map: async () => {
			self.ar_instances = [];
		},
	});
}; //end build

/**
 * ATTACH
 * Waits for the map, then adds every functionality to it. Core calls it again after
 * each re-render of the component, which builds a new map, so the wait is here and
 * not in build(). A map that never comes throws the labelled reason, shown once by
 * core, which then releases the tool.
 *
 * @returns {Promise<boolean>} true once everything is on the map
 * @throws {ApiError} when there is no map component or its map did not load
 */
tool_uca_maps.prototype.attach = async function () {
	const self = this;

	self.map_ready = await self.wait_for_map();
	if (!self.map_ready) {
		throw client_error(
			self.geolocation
				? self.get_tool_label('map_not_ready') ||
						'The map did not finish loading. Click the tool button again with the map in view.'
				: self.get_tool_label('map_not_found') || 'No map component found for this tool.',
		);
	}

	// ORDER MATTERS: every button appends to one shared bar (toolbar.js), so
	// this is the top-to-bottom order. New buttons were appended, never slotted
	// in, so a known order does not move; that is why Legend sits lower than in
	// v6. Catastro/UA are gated on the record's language (catastro.js), as in v6.
	self.attach_console();
	self.attach_map_image_download_control();
	self.attach_object_viewer();
	self.attach_onexone();
	self.attach_xyz_basemaps();
	self.attach_wms_services();
	self.attach_catastro();
	self.attach_administrative_units();
	self.attach_file_upload();
	self.attach_place_search();
	self.attach_geolocate();
	self.attach_legend();
	self.attach_roman_empire();
	// not a button: permanent map furniture in the bottom-right corner (scale_bar.js)
	self.attach_scale_bar();
	// not a button: the image half's own lifecycle hook, which rebuilds the
	// overlays already saved on this record and keeps them following their
	// carrier objects (image_upload.js)
	self.attach_image_overlays();

	return true;
}; //end attach

/**
 * DETACH
 * Every detach_X, in the reverse order of attach(): each takes off what its attach
 * added (buttons, panels, listeners, subscriptions, overlays) and gives back what
 * it took over. Tolerates a map already gone: core detaches after the component
 * dropped it. Keeps self.geolocation, which the next attach() needs.
 *
 * @returns {Promise<boolean>} always true
 */
tool_uca_maps.prototype.detach = async function () {
	const self = this;

	detach_image_overlays(self);
	detach_scale_bar(self);
	detach_roman_empire(self);
	detach_legend(self);
	detach_geolocate(self);
	detach_place_search(self);
	detach_file_upload(self);
	detach_administrative_units(self);
	detach_catastro(self);
	detach_wms_services(self);
	detach_xyz_basemaps(self);
	detach_onexone(self);
	detach_object_viewer(self);
	detach_map_image_download_control(self);
	detach_console(self);

	return true;
}; //end detach

/**
 * WAIT_FOR_MAP
 * Polls for `self.geolocation.map`: component_geolocation builds Leaflet lazily
 * (`lazy_in_viewport`, un-awaited) and fires no "map ready" event. Gives up if the tool is
 * destroyed meanwhile; destroy() nulls self.geolocation first, so each read checks both.
 *
 * @returns {Promise<boolean>} true once the map exists; false on timeout or no map component
 */
tool_uca_maps.prototype.wait_for_map = async function () {
	const self = this;

	if (!self.geolocation) {
		return false;
	}

	const deadline = Date.now() + MAP_WAIT_TIMEOUT_MS;
	while (Date.now() < deadline) {
		if (self.status === 'destroyed' || !self.geolocation) {
			return false;
		}
		if (self.geolocation.map) {
			return true;
		}
		await pause(MAP_WAIT_INTERVAL_MS);
	}

	return Boolean(self.geolocation?.map);
}; //end wait_for_map

/**
 * GET_CAPABILITIES
 * Calls the server 'get_capabilities' action (gazetteers, linked-image import).
 * Permission 'record_tipo': needs the map component's tipo + a record in scope.
 *
 * @returns {Promise<Object>} API response envelope; response.result on success
 *   is the UcaMapsCapabilities shape (tools/tool_uca_maps/server/capabilities.ts)
 */
tool_uca_maps.prototype.get_capabilities = async function () {
	const self = this;

	const response = await self.tool_request({
		action: 'get_capabilities',
		retries: 1,
		timeout: LOOKUP_TIMEOUT_MS,
		options: {
			tipo: self.geolocation.tipo,
			section_id: self.geolocation.section_id,
			section_tipo: self.geolocation.section_tipo,
		},
	});

	if (SHOW_DEVELOPER === true) {
		console.log('-> get_capabilities API response:', response);
	}

	return response;
}; //end get_capabilities

/**
 * WRAPPERS
 * The render files call these self.<method> wrappers instead of importing the
 * logic modules: each X.js already imports its render_X.js, and the reverse import
 * would close a cycle.
 */

/** object_console.js / map_image_download.js / object_viewer.js / onexone.js attach,
 * with map_image_download.js's one other wrapper; the rest are grouped further down. */
tool_uca_maps.prototype.attach_console = function () {
	attach_console(this);
}; //end attach_console

tool_uca_maps.prototype.attach_map_image_download_control = function () {
	attach_map_image_download_control(this);
}; //end attach_map_image_download_control

tool_uca_maps.prototype.download_map_image = function (format, file_name) {
	return download_map_image(this, format, file_name);
}; //end download_map_image

tool_uca_maps.prototype.attach_object_viewer = function () {
	attach_object_viewer(this);
}; //end attach_object_viewer

tool_uca_maps.prototype.attach_onexone = function () {
	attach_onexone(this);
}; //end attach_onexone

/** xyz_basemaps.js wrappers. */
tool_uca_maps.prototype.attach_xyz_basemaps = function () {
	attach_xyz_basemaps(this);
}; //end attach_xyz_basemaps

tool_uca_maps.prototype.add_basemap = function (fields) {
	return add_basemap(this, fields);
}; //end add_basemap

tool_uca_maps.prototype.delete_basemap = function (index) {
	return delete_basemap(this, index);
}; //end delete_basemap

tool_uca_maps.prototype.delete_saved_basemap = function (id) {
	return delete_saved_basemap(this, id);
}; //end delete_saved_basemap

tool_uca_maps.prototype.move_basemap = function (index, direction) {
	return move_basemap(this, index, direction);
}; //end move_basemap

/** wms_services.js wrappers. */
tool_uca_maps.prototype.attach_wms_services = function () {
	attach_wms_services(this);
}; //end attach_wms_services

tool_uca_maps.prototype.search_wms_layers = function (raw_url) {
	return search_wms_layers(this, raw_url);
}; //end search_wms_layers

tool_uca_maps.prototype.clear_wms_search = function () {
	return clear_wms_search(this);
}; //end clear_wms_search

tool_uca_maps.prototype.add_wms_layer = function (fields) {
	return add_wms_layer(this, fields);
}; //end add_wms_layer

tool_uca_maps.prototype.wms_sources = function () {
	return wms_sources(this);
}; //end wms_sources

tool_uca_maps.prototype.toggle_wms_layer = function (id) {
	return toggle_wms_layer(this, id);
}; //end toggle_wms_layer

tool_uca_maps.prototype.set_wms_layer_opacity = function (id, opacity) {
	return set_wms_layer_opacity(this, id, opacity);
}; //end set_wms_layer_opacity

tool_uca_maps.prototype.delete_wms_layer = function (id) {
	return delete_wms_layer(this, id);
}; //end delete_wms_layer

/**
 * catastro.js / administrative_units.js: attach only; neither panel has a
 * control that writes back to the instance.
 */
tool_uca_maps.prototype.attach_catastro = function () {
	attach_catastro(this);
}; //end attach_catastro

tool_uca_maps.prototype.attach_administrative_units = function () {
	attach_administrative_units(this);
}; //end attach_administrative_units

/** vector_upload.js (vector half) / image_upload.js / image_edit.js (image half) wrappers. */
tool_uca_maps.prototype.attach_file_upload = function () {
	attach_file_upload(this);
}; //end attach_file_upload

tool_uca_maps.prototype.upload_vector_file = function (file, projection) {
	return upload_vector_file(this, file, projection);
}; //end upload_vector_file

tool_uca_maps.prototype.upload_image_file = function (file) {
	return upload_image_file(this, file);
}; //end upload_image_file

tool_uca_maps.prototype.attach_image_overlays = function () {
	attach_image_overlays(this);
}; //end attach_image_overlays

tool_uca_maps.prototype.set_image_display = function (layer, values, do_commit) {
	set_image_display(this, layer, values, do_commit);
}; //end set_image_display

tool_uca_maps.prototype.get_image_href = function (layer) {
	return get_image_href(layer);
}; //end get_image_href

tool_uca_maps.prototype.download_image = function (layer, format, quality, file_name) {
	return download_image(this, layer, format, quality, file_name);
}; //end download_image

tool_uca_maps.prototype.is_image_editing = function (layer) {
	return is_image_editing(layer);
}; //end is_image_editing

tool_uca_maps.prototype.set_image_interactive = function (layer, active) {
	set_image_interactive(this, layer, active);
}; //end set_image_interactive

/**
 * place_search.js / geolocate.js / scale_bar.js wrappers. The scale bar takes no
 * user input, so it needs nothing beyond attach.
 */
tool_uca_maps.prototype.attach_place_search = function () {
	attach_place_search(this);
}; //end attach_place_search

tool_uca_maps.prototype.search_places = function (raw_query) {
	return search_places(this, raw_query);
}; //end search_places

tool_uca_maps.prototype.focus_place_result = function (index) {
	return focus_place_result(this, index);
}; //end focus_place_result

tool_uca_maps.prototype.clear_place_search = function () {
	clear_place_search(this);
}; //end clear_place_search

tool_uca_maps.prototype.attach_geolocate = function () {
	attach_geolocate(this);
}; //end attach_geolocate

tool_uca_maps.prototype.attach_scale_bar = function () {
	attach_scale_bar(this);
}; //end attach_scale_bar

/** legend.js wrappers. */
tool_uca_maps.prototype.attach_legend = function () {
	attach_legend(this);
}; //end attach_legend

tool_uca_maps.prototype.set_legend_title = function (text) {
	return set_legend_title(this, text);
}; //end set_legend_title

tool_uca_maps.prototype.set_legend_visible = function (visible) {
	return set_legend_visible(this, visible);
}; //end set_legend_visible

tool_uca_maps.prototype.add_legend_group = function () {
	return add_legend_group(this);
}; //end add_legend_group

tool_uca_maps.prototype.delete_legend_group = function (index) {
	return delete_legend_group(this, index);
}; //end delete_legend_group

tool_uca_maps.prototype.set_legend_group_name = function (index, text) {
	return set_legend_group_name(this, index, text);
}; //end set_legend_group_name

tool_uca_maps.prototype.add_legend_symbol = function (group_index) {
	return add_legend_symbol(this, group_index);
}; //end add_legend_symbol

tool_uca_maps.prototype.delete_legend_symbol = function (group_index, symbol_index) {
	return delete_legend_symbol(this, group_index, symbol_index);
}; //end delete_legend_symbol

tool_uca_maps.prototype.set_legend_symbol_label = function (group_index, symbol_index, text) {
	return set_legend_symbol_label(this, group_index, symbol_index, text);
}; //end set_legend_symbol_label

tool_uca_maps.prototype.set_legend_symbol_icon = function (group_index, symbol_index, file) {
	return set_legend_symbol_icon(this, group_index, symbol_index, file);
}; //end set_legend_symbol_icon

tool_uca_maps.prototype.set_legend_symbol_drawing = function (group_index, symbol_index, drawing) {
	return set_legend_symbol_drawing(this, group_index, symbol_index, drawing);
}; //end set_legend_symbol_drawing

tool_uca_maps.prototype.move_legend_group = function (index, offset) {
	return move_legend_group(this, index, offset);
}; //end move_legend_group

tool_uca_maps.prototype.move_legend_symbol = function (group_index, symbol_index, offset) {
	return move_legend_symbol(this, group_index, symbol_index, offset);
}; //end move_legend_symbol

/** roman_empire.js wrappers. */
tool_uca_maps.prototype.attach_roman_empire = function () {
	attach_roman_empire(this);
}; //end attach_roman_empire

tool_uca_maps.prototype.search_roman = function (source, params) {
	return search_roman(this, source, params);
}; //end search_roman

tool_uca_maps.prototype.add_roman_result = function (index) {
	return add_roman_result(this, index);
}; //end add_roman_result

tool_uca_maps.prototype.clear_roman_search = function () {
	return clear_roman_search(this);
}; //end clear_roman_search

tool_uca_maps.prototype.roman_min_query = function (source, type) {
	return roman_min_query(source, type);
}; //end roman_min_query

tool_uca_maps.prototype.close_roman_suggestions = function () {
	return close_roman_suggestions(this);
}; //end close_roman_suggestions

tool_uca_maps.prototype.hold_roman_suggestions = function () {
	return hold_roman_suggestions(this);
}; //end hold_roman_suggestions

tool_uca_maps.prototype.cancel_roman_search_timer = function () {
	return cancel_roman_search_timer(this);
}; //end cancel_roman_search_timer

/** object_viewer.js wrappers. */
tool_uca_maps.prototype.collect_objects = function () {
	return collect_objects(this);
}; //end collect_objects

tool_uca_maps.prototype.set_object_display = function (layer, visible) {
	return set_object_display(this, layer, visible);
}; //end set_object_display

tool_uca_maps.prototype.center_on_object = function (layer) {
	return center_on_object(this, layer);
}; //end center_on_object

/**
 * object_console.js / object_elevation.js / object_image.js wrappers. The modules
 * still export the raw functions, which the client gate calls without building a
 * tool instance.
 */
tool_uca_maps.prototype.compute_info = function (layer) {
	return compute_info(this, layer);
}; //end compute_info

tool_uca_maps.prototype.format_polygon_area = function (area_m2) {
	return format_polygon_area(area_m2);
}; //end format_polygon_area

tool_uca_maps.prototype.fetch_elevation = function (layer) {
	return fetch_elevation(this, layer);
}; //end fetch_elevation

tool_uca_maps.prototype.associate_image = function (layer, file) {
	return associate_image(this, layer, file);
}; //end associate_image

tool_uca_maps.prototype.object_images = function (layer) {
	return object_images(layer);
}; //end object_images

tool_uca_maps.prototype.object_image_url = function (image) {
	return object_image_url(image);
}; //end object_image_url

tool_uca_maps.prototype.remove_object_image = function (layer, index) {
	return remove_object_image(this, layer, index);
}; //end remove_object_image

tool_uca_maps.prototype.linked_images = function (layer) {
	return linked_images(layer);
}; //end linked_images

tool_uca_maps.prototype.external_images_enabled = function () {
	return external_images_enabled(this);
}; //end external_images_enabled

tool_uca_maps.prototype.import_linked_images = function (layer, on_progress) {
	return import_linked_images(this, layer, on_progress);
}; //end import_linked_images

tool_uca_maps.prototype.get_reserved_property_keys = function () {
	return RESERVED_PROPERTY_KEYS;
}; //end get_reserved_property_keys

tool_uca_maps.prototype.get_computed_property_keys = function (layer) {
	return computed_property_keys(layer);
}; //end get_computed_property_keys

tool_uca_maps.prototype.is_protected_property_key = function (layer, key) {
	return is_protected_property_key(layer, key);
}; //end is_protected_property_key

tool_uca_maps.prototype.set_style_field = function (layer, field, value) {
	return set_style_field(this, layer, field, value);
}; //end set_style_field

tool_uca_maps.prototype.set_object_color = function (layer, value) {
	return set_object_color(this, layer, value);
}; //end set_object_color

tool_uca_maps.prototype.set_property = function (layer, key, value) {
	return set_property(this, layer, key, value);
}; //end set_property

tool_uca_maps.prototype.delete_property = function (layer, key) {
	return delete_property(this, layer, key);
}; //end delete_property

tool_uca_maps.prototype.download_vector = function (layer, format) {
	return download_vector(this, layer, format);
}; //end download_vector

tool_uca_maps.prototype.download_object_pdf = function (layer) {
	return download_object_pdf(this, layer);
}; //end download_object_pdf

tool_uca_maps.prototype.toggle_centroid = function (layer) {
	return toggle_centroid(this, layer);
}; //end toggle_centroid

tool_uca_maps.prototype.toggle_uncertainty = function (layer) {
	return toggle_uncertainty(this, layer);
}; //end toggle_uncertainty

tool_uca_maps.prototype.set_hierarchy = function (layer, edge, checked) {
	return set_hierarchy(this, layer, edge, checked);
}; //end set_hierarchy

tool_uca_maps.prototype.sync_measurements = function (layer) {
	return sync_measurements(this, layer);
}; //end sync_measurements

tool_uca_maps.prototype.is_geoman_edition = function (layer) {
	return is_geoman_edition(layer);
}; //end is_geoman_edition

tool_uca_maps.prototype.has_geoman_edition = function (layer) {
	return has_geoman_edition(layer);
}; //end has_geoman_edition

tool_uca_maps.prototype.set_geoman_edition = function (layer, enabled) {
	return set_geoman_edition(this, layer, enabled);
}; //end set_geoman_edition

/**
 * DESTROY
 * Core detaches before it destroys; detach() again is a no-op then, and it is what
 * keeps a destroy that comes another way from leaving anything stuck to the map,
 * which belongs to component_geolocation and outlives the tool (the v6 defect).
 *
 * @param {boolean} [delete_self=true]
 * @param {boolean} [delete_dependencies=false]
 * @param {boolean} [remove_dom=false]
 * @returns {Promise<Object>} same shape as common.prototype.destroy
 */
tool_uca_maps.prototype.destroy = async function (delete_self, delete_dependencies, remove_dom) {
	const self = this;

	await self.detach();
	self.geolocation = null;

	// common.destroy drops events_tokens only with delete_self; with the map
	// detached above, a kept subscription would only fire into a torn-down tool
	for (const token of self.events_tokens || []) {
		event_manager.unsubscribe(token);
	}
	self.events_tokens = [];

	// the standard instance teardown, same pattern as component_geolocation's own
	// destroy override; an omitted argument takes common's default there
	return common.prototype.destroy.call(self, delete_self, delete_dependencies, remove_dom);
}; //end destroy

// @license-end

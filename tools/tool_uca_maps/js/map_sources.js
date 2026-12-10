// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*eslint no-undef: "error"*/

/**
 * MAP_SOURCES
 * The XYZ and WMS layers a user adds live in the record, as the geolocation entry's
 * `sources`, drawn by the component through the tile proxy (`build_source_layers`). The tool
 * only edits that list, through the component's own save path: adding or deleting a layer
 * IS the commit ("Add and save"), because the proxy only serves a source the server numbered.
 *
 * @module map_sources
 */

import { request_failed } from '../../../core/common/js/api_error.js';
import { outcome_unknown } from '../../../core/common/js/error_dispatch.js';
import { deregister_unsaved_instance } from '../../../core/common/js/events.js';
import { clone, is_equal } from '../../../core/common/js/utils/util.js';
import { is_control_code, MAX_ATTRIBUTION_LENGTH } from './core_limits.js';

/**
 * PLAIN_ATTRIBUTION
 * An attribution as the server keeps it: plain text (no `<` or `>`), no control character
 * (a line break in a WMS `<Title>` becomes a space), runs of white space as one, trimmed,
 * at most MAX_ATTRIBUTION_LENGTH. Normalized here, so the save is not refused and a source
 * compares equal to the one the record stores.
 *
 * @param {*} text
 * @returns {string}
 */
export const plain_attribution = function (text) {
	const spaced = Array.from(String(text ?? ''), (char) =>
		is_control_code(char.codePointAt(0)) ? ' ' : char,
	).join('');

	return spaced
		.replace(/[<>]/g, '')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, MAX_ATTRIBUTION_LENGTH)
		.trim();
}; //end plain_attribution

/**
 * STORED_SOURCES
 * The sources the record stores, numbered by the server, optionally of one `type`. An
 * unnumbered source (a refused save left it in the model) has no tile the proxy could serve.
 *
 * @param {Object} self - tool_uca_maps instance
 * @param {string} [type] - 'xyz' | 'wms'
 * @returns {Array<Object>} the stored source objects (read-only: never mutate them)
 */
export const stored_sources = function (self, type) {
	const entry = self.geolocation && self.geolocation.get_stored_entry(0);
	const sources = entry && Array.isArray(entry.sources) ? entry.sources : [];

	return sources.filter(
		(source) =>
			source &&
			Number.isInteger(source.id) &&
			source.id > 0 &&
			(type === undefined || source.type === type),
	);
}; //end stored_sources

/**
 * DEFAULT_SOURCE
 * The component's ontology default named `id` (`properties.map_sources`), as core
 * describes it for drawing, or null. What an installation configures for a provider it
 * has accepted the terms of: the tool draws it through the tile proxy.
 *
 * @param {Object} self - tool_uca_maps instance
 * @param {string} id - the default's name
 * @returns {Object|null} {kind, id, type, params, attribution, name}
 */
export const default_source = function (self, id) {
	const entries =
		self.geolocation && typeof self.geolocation.get_source_entries === 'function'
			? self.geolocation.get_source_entries(0)
			: [];
	return entries.find((entry) => entry.kind === 'default' && entry.id === id) || null;
}; //end default_source

/**
 * SOURCE_LAYER
 * The component's own Leaflet layer for a stored source, or null.
 *
 * @param {Object} self - tool_uca_maps instance
 * @param {number} id - the source's number
 * @returns {Object|null} Leaflet TileLayer
 */
export const source_layer = function (self, id) {
	const item =
		self.geolocation && self.geolocation.source_layers
			? self.geolocation.source_layers['stored:' + id]
			: null;

	return item ? item.layer : null;
}; //end source_layer

/**
 * IS_BUSY
 * A save of the component is running or queued (the fields core's settle() reads, and
 * change_value's own queue guard). The tool's Leaflet buttons and the keyboard still reach
 * the panels during a save, and a call core queues is answered at once with a Function,
 * not by the server.
 *
 * @param {Object} geolocation - component_geolocation instance
 * @returns {boolean}
 */
const is_busy = function (geolocation) {
	return Boolean(
		geolocation.change_value_promise ||
			geolocation.saving_promise ||
			geolocation.changing === true ||
			geolocation.status === 'changing' ||
			(Array.isArray(geolocation.change_value_pool) && geolocation.change_value_pool.length > 0),
	);
}; //end is_busy

const MAX_WAIT_ROUNDS = 200;

/**
 * RETIRE_REFUSED
 * Core keeps a refused item to send again first on the next save, and marks the record
 * unsaved. The tool has said the layer was not saved: nothing of it is retried (on a record
 * with no value, that retry would store an entry nobody entered). What the user has pending
 * stays queued; a degraded answer had emptied the queue.
 *
 * @param {Object} geolocation - component_geolocation instance
 * @param {Object} item - the refused changed_data item
 * @param {boolean} pending_queue - the queue held the user's edits before the save
 * @returns {void}
 */
const retire_refused = function (geolocation, item, pending_queue) {
	if (Array.isArray(geolocation.failed_changed_data)) {
		const kept = geolocation.failed_changed_data.filter((one) => one !== item);
		geolocation.failed_changed_data = kept.length > 0 ? kept : null;
	}
	if (geolocation.data && Array.isArray(geolocation.data.changed_data)) {
		geolocation.data.changed_data = geolocation.data.changed_data.filter((one) => one !== item);
	}
	if (pending_queue && geolocation.current_value && geolocation.current_value[0]) {
		geolocation.set_changed_data(geolocation.build_changed_data_item(0));
	}
	const pending =
		Array.isArray(geolocation.failed_changed_data) ||
		(geolocation.data &&
			Array.isArray(geolocation.data.changed_data) &&
			geolocation.data.changed_data.length > 0);
	if (!pending) {
		deregister_unsaved_instance(geolocation);
	}
	geolocation.update_changed_indicator(0);
}; //end retire_refused

/**
 * SAVE_SOURCES
 * Saves the STORED entry with only its `sources` replaced by `edit(current)`: other map
 * edits pending in the buffer (view, drawings, legend) stay pending, never committed by
 * adding a layer. The buffer is not written before the answer, so a refused save has
 * nothing to take back there; only what change_value and core's retry queue kept.
 *
 * @param {Object} self - tool_uca_maps instance
 * @param {function(Array<Object>): Array<Object>} edit - gets a copy, returns the new list
 * An earlier save still pending (refused, or its answer lost) is refused here: core sends it
 * first on the next save, and this entry, built on the stored value, would overwrite it. A
 * save whose answer is lost is left as core holds it (it sends it again): not undone, and its
 * sources go into the buffer, or the map's next save would send the old list after it. Both
 * mark the map changed, so its Save button sends what is pending, as the panel asks.
 *
 * @returns {Promise<{ok: boolean, new_ids?: Array<number>, reason?: 'pending'|'unknown'}>}
 *   new_ids: numbers the save added
 */
const save_sources = async function (self, edit) {
	const geolocation = self.geolocation;
	// settle() would save what is pending. The last check and change_value run with no
	// await between them: two calls waiting on one save both wake to an idle component
	for (let round = 0; is_busy(geolocation); round++) {
		if (round >= MAX_WAIT_ROUNDS) {
			return { ok: false };
		}
		const running = geolocation.change_value_promise || geolocation.saving_promise;
		await (running
			? Promise.allSettled([running])
			: new Promise((resolve) => setTimeout(resolve, 0)));
	}
	if (geolocation.failed_changed_data || geolocation.unknown_outcome_save) {
		geolocation.is_data_changed = true;
		return { ok: false, reason: 'pending' };
	}
	const before_ids = new Set(stored_sources(self).map((source) => source.id));

	const stored = geolocation.get_stored_entry(0);
	const value = stored ? clone(stored) : {};
	const next = edit(Array.isArray(value.sources) ? value.sources : []);
	if (next.length > 0) {
		value.sources = next;
	} else {
		// biome-ignore lint/performance/noDelete: no own sources is no `sources` key in the stored value, never an undefined one
		delete value.sources;
	}

	// learn_saved_map_definition puts the stored legend back in the buffer after the save,
	// and the save empties core's queue: both are what the user has not saved yet
	const buffer = geolocation.current_value && geolocation.current_value[0];
	const pending_legend =
		buffer && !is_equal(buffer.legend, stored ? stored.legend : undefined)
			? { legend: buffer.legend }
			: null;
	const pending_queue =
		Array.isArray(geolocation.data.changed_data) && geolocation.data.changed_data.length > 0;

	const entry_id = stored && stored.id !== undefined && stored.id !== null ? stored.id : null;
	const item = Object.freeze({ action: 'update', key: 0, id: entry_id, value });
	const api_response = await geolocation.change_value({ changed_data: [item], refresh: false });

	if (api_response && request_failed(api_response) && outcome_unknown(api_response.error)) {
		const buffer_now = geolocation.current_value && geolocation.current_value[0];
		if (buffer_now) {
			if (value.sources) {
				buffer_now.sources = clone(value.sources);
			} else {
				// biome-ignore lint/performance/noDelete: the save sent no `sources` key
				delete buffer_now.sources;
			}
		}
		geolocation.is_data_changed = true;
		return { ok: false, reason: 'unknown' };
	}
	if (!api_response || request_failed(api_response) || geolocation.data_degraded === true) {
		// change_value put `value` in core's model: in the stored entry's place, or appended
		// when it had no id (update_data_value's rule)
		const entries = geolocation.data && geolocation.data.entries;
		const at = Array.isArray(entries) ? entries.indexOf(value) : -1;
		if (at !== -1) {
			if (entry_id !== null) {
				entries[at] = stored;
			} else {
				entries.splice(at, 1);
			}
		}
		retire_refused(geolocation, item, pending_queue);
		return { ok: false };
	}

	const live = geolocation.current_value && geolocation.current_value[0];
	if (live) {
		if (pending_legend) {
			if (pending_legend.legend === undefined) {
				// biome-ignore lint/performance/noDelete: the pending buffer had no legend, so it gets none back
				delete live.legend;
			} else {
				live.legend = pending_legend.legend;
			}
		}
		if (pending_queue) {
			geolocation.set_changed_data(geolocation.build_changed_data_item(0));
		}
	}

	const new_ids = stored_sources(self)
		.map((source) => source.id)
		.filter((id) => !before_ids.has(id));

	return { ok: true, new_ids };
}; //end save_sources

/**
 * ADD_SOURCE
 * Appends `source` (no id: the server numbers it) and saves; the layer the component
 * builds for it is switched on, since the user asked to see it. A source equal to one the
 * record already stores is not saved twice (the server would number a copy): that one is
 * switched on.
 *
 * @param {Object} self - tool_uca_maps instance
 * @param {Object} source - {type, url, params, attribution}
 * @returns {Promise<{ok: boolean, id?: number, reason?: string}>} reason: see save_sources
 */
export const add_source = async function (self, source) {
	let id = find_equal_source_id(self, source);
	if (id === null) {
		const result = await save_sources(self, (list) => [...list, source]);
		if (!result.ok) {
			return { ok: false, reason: result.reason };
		}
		id = result.new_ids[0] ?? null;
	}

	// the tool may have been torn down while the save was on the wire
	const map = self.geolocation && self.geolocation.map;
	const layer = id !== null ? source_layer(self, id) : null;
	if (layer && map && !map.hasLayer(layer)) {
		layer.addTo(map);
	}

	return { ok: true, id: id ?? undefined };
}; //end add_source

/**
 * FIND_EQUAL_SOURCE_ID
 * The number of the stored source with the same type, address and parameters, or null.
 * The attribution is left out: it is the layer's credit, not what it draws, so a second
 * spelling of it would save the same tiles twice.
 *
 * @param {Object} self
 * @param {Object} source
 * @returns {number|null}
 */
const find_equal_source_id = function (self, source) {
	// key by key: the record's jsonb hands the params back in its own key order
	const same_params = (a, b) => {
		const [left, right] = [a || {}, b || {}];
		const keys = Object.keys(left);
		return (
			keys.length === Object.keys(right).length &&
			keys.every((key) => Object.hasOwn(right, key) && left[key] === right[key])
		);
	};
	const match = stored_sources(self, source.type).find(
		(stored) => stored.url === source.url && same_params(stored.params, source.params),
	);

	return match ? match.id : null;
}; //end find_equal_source_id

/**
 * DELETE_SOURCE
 * Removes the stored source numbered `id` and saves.
 *
 * @param {Object} self - tool_uca_maps instance
 * @param {number} id
 * @returns {Promise<{ok: boolean, reason?: string}>} reason: see save_sources
 */
export const delete_source = async function (self, id) {
	if (!stored_sources(self).some((source) => source.id === id)) {
		return { ok: false };
	}

	const result = await save_sources(self, (list) => list.filter((source) => source.id !== id));

	return result.ok ? { ok: true } : { ok: false, reason: result.reason };
}; //end delete_source

/**
 * SAVE_ERROR_TEXT
 * The panel's line for a failed save: what to do differs when an earlier save is pending,
 * or when this one may have been stored after all.
 *
 * @param {Object} self - tool_uca_maps instance
 * @param {{reason?: string}} result - what add_source / delete_source answered
 * @param {string} otherwise - the panel's own "could not be saved" line
 * @returns {string}
 */
export const save_error_text = function (self, result, otherwise) {
	if (result.reason === 'pending') {
		return (
			self.get_tool_label('sources_save_pending') ||
			'An earlier save of this map is still pending. Save the map first, then add or remove the layer.'
		);
	}
	if (result.reason === 'unknown') {
		return (
			self.get_tool_label('sources_save_unknown') ||
			'The answer did not arrive: the change may have been saved or not. Save the map to find out.'
		);
	}
	return otherwise;
}; //end save_error_text

// @license-end
